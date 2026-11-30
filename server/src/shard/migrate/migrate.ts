import { randomUUID } from 'node:crypto';
import {
  assertTransition,
  isActive,
  isMigrationState,
  isTerminal,
  type MigrationState,
} from './state-machine.js';

/**
 * shard.migrate — single-tenant shard migration orchestration.
 *
 * Layering (co-located per task card):
 *   handler  : validate input, map errors to codes, orchestrate
 *   service  : business rules (scope lock, fence, verification, CAS cutover)
 *   repo     : persistence via injected deps
 */

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MIGRATION_IN_PROGRESS'
  | 'MIGRATION_NOT_FOUND'
  | 'MIGRATION_INVALID_TRANSITION'
  | 'FENCE_NOT_ACQUIRED'
  | 'OLD_TX_STILL_OPEN'
  | 'VERIFICATION_FAILED'
  | 'CAS_ROUTE_FAILED'
  | 'EPOCH_REUSE_FORBIDDEN'
  | 'INTERNAL';

export class MigrateError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MigrateError';
  }
}

export interface MigrationRecord {
  migrationId: string;
  tenantId: string;
  fromShard: string;
  toShard: string;
  state: MigrationState;
  epoch: number;
  /** Epochs that have ever been used for this tenant; must never be reused. */
  usedEpochs: number[];
  /** Whether the write barrier has been engaged (old shard blocked). */
  writeBlocked: boolean;
  /** Whether the route has been CAS-switched to the new shard. */
  routeCutover: boolean;
  updatedAt: string;
}

export interface VerificationCounts {
  rows: number;
  checksum: string;
  businessTotal: number;
}

export interface VerificationResult {
  ok: boolean;
  reason?: string;
  source: VerificationCounts;
  target: VerificationCounts;
}

export interface FenceHandle {
  fenceId: string;
  tenantId: string;
  exclusive: true;
  released: boolean;
}

export interface MigrationRepo {
  /** Acquire the single-tenant migration scope lock; null if already held. */
  acquireScopeLock(tenantId: string): Promise<boolean>;
  releaseScopeLock(tenantId: string): Promise<void>;
  getMigration(migrationId: string): Promise<MigrationRecord | null>;
  findActiveByTenant(tenantId: string): Promise<MigrationRecord | null>;
  saveMigration(record: MigrationRecord): Promise<void>;
  /** CAS route switch: only succeeds if current epoch matches expected. */
  casSwitchRoute(input: {
    tenantId: string;
    fromShard: string;
    toShard: string;
    expectedEpoch: number;
    newEpoch: number;
  }): Promise<boolean>;
  appendEvidence(input: {
    migrationId: string;
    step: MigrationState;
    detail: string;
    at: string;
  }): Promise<void>;
}

export interface FenceService {
  /** Acquire exclusive write fence for tenant; waits for old tx to drain. */
  acquireExclusive(tenantId: string): Promise<FenceHandle>;
  /** Engage the write barrier: old shard becomes blocked (no dual write). */
  engageBarrier(handle: FenceHandle): Promise<void>;
  /** Check whether any old transactions are still open. */
  hasOpenOldTransactions(tenantId: string): Promise<boolean>;
  release(handle: FenceHandle): Promise<void>;
}

export interface Verifier {
  verify(input: {
    tenantId: string;
    fromShard: string;
    toShard: string;
  }): Promise<VerificationResult>;
}

export interface MigrateDeps {
  repo: MigrationRepo;
  fence: FenceService;
  verifier: Verifier;
  newId?: () => string;
  now?: () => string;
}

export interface MigrateInput {
  tenantId: string;
  fromShard: string;
  toShard: string;
  /** Optional explicit migration id; generated when omitted. */
  migrationId?: string;
  /** Optional target epoch; must not have been used before. */
  targetEpoch?: number;
}

export interface MigrateOutput {
  migrationId: string;
  tenantId: string;
  state: MigrationState;
  epoch: number;
  routeCutover: boolean;
  writeBlocked: boolean;
}

const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHARD_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Handler-level input validation. Throws MigrateError('INVALID_ARGUMENT').
 */
export function validateInput(input: unknown): MigrateInput {
  if (input == null || typeof input !== 'object') {
    throw new MigrateError('INVALID_ARGUMENT', 'input must be an object');
  }
  const raw = input as Record<string, unknown>;
  const tenantId = raw['tenantId'];
  const fromShard = raw['fromShard'];
  const toShard = raw['toShard'];
  if (!isNonEmptyString(tenantId) || !TENANT_RE.test(tenantId)) {
    throw new MigrateError('INVALID_ARGUMENT', 'tenantId is invalid');
  }
  if (!isNonEmptyString(fromShard) || !SHARD_RE.test(fromShard)) {
    throw new MigrateError('INVALID_ARGUMENT', 'fromShard is invalid');
  }
  if (!isNonEmptyString(toShard) || !SHARD_RE.test(toShard)) {
    throw new MigrateError('INVALID_ARGUMENT', 'toShard is invalid');
  }
  if (fromShard === toShard) {
    throw new MigrateError('INVALID_ARGUMENT', 'fromShard and toShard must differ');
  }
  const migrationId = raw['migrationId'];
  if (migrationId !== undefined && (!isNonEmptyString(migrationId) || migrationId.length > 128)) {
    throw new MigrateError('INVALID_ARGUMENT', 'migrationId is invalid');
  }
  const targetEpoch = raw['targetEpoch'];
  if (
    targetEpoch !== undefined &&
    (typeof targetEpoch !== 'number' || !Number.isInteger(targetEpoch) || targetEpoch < 1)
  ) {
    throw new MigrateError('INVALID_ARGUMENT', 'targetEpoch must be a positive integer');
  }
  const out: MigrateInput = { tenantId, fromShard, toShard };
  if (migrationId !== undefined) out.migrationId = migrationId;
  if (targetEpoch !== undefined) out.targetEpoch = targetEpoch;
  return out;
}

function pickNewId(deps: MigrateDeps): () => string {
  return deps.newId ?? randomUUID;
}

function pickNow(deps: MigrateDeps): () => string {
  return deps.now ?? (() => new Date().toISOString());
}

async function advance(
  deps: MigrateDeps,
  record: MigrationRecord,
  to: MigrationState,
  detail: string,
): Promise<MigrationRecord> {
  const nextState = assertTransition(record.state, to);
  const now = pickNow(deps);
  const updated: MigrationRecord = { ...record, state: nextState, updatedAt: now() };
  await deps.repo.saveMigration(updated);
  await deps.repo.appendEvidence({
    migrationId: updated.migrationId,
    step: nextState,
    detail,
    at: updated.updatedAt,
  });
  return updated;
}

function assertVerification(result: VerificationResult): void {
  if (!result.ok) {
    throw new MigrateError(
      'VERIFICATION_FAILED',
      `verification failed: ${result.reason ?? 'unknown reason'}`,
    );
  }
  const { source, target } = result;
  if (source.rows !== target.rows) {
    throw new MigrateError(
      'VERIFICATION_FAILED',
      `row count mismatch: source=${source.rows} target=${target.rows}`,
    );
  }
  if (source.checksum !== target.checksum) {
    throw new MigrateError('VERIFICATION_FAILED', 'checksum mismatch');
  }
  if (source.businessTotal !== target.businessTotal) {
    throw new MigrateError(
      'VERIFICATION_FAILED',
      `business total mismatch: source=${source.businessTotal} target=${target.businessTotal}`,
    );
  }
}

/**
 * Core service routine. Assumes input already validated.
 */
async function runMigration(deps: MigrateDeps, input: MigrateInput): Promise<MigrateOutput> {
  const { tenantId, fromShard, toShard } = input;
  const newId = pickNewId(deps);
  const now = pickNow(deps);

  const locked = await deps.repo.acquireScopeLock(tenantId);
  if (!locked) {
    throw new MigrateError(
      'MIGRATION_IN_PROGRESS',
      `another migration is in progress for tenant ${tenantId}`,
    );
  }

  let fence: FenceHandle | null = null;
  try {
    const existing = await deps.repo.findActiveByTenant(tenantId);
    if (existing && isActive(existing.state)) {
      throw new MigrateError(
        'MIGRATION_IN_PROGRESS',
        `active migration ${existing.migrationId} already exists for tenant ${tenantId}`,
      );
    }

    const migrationId = input.migrationId ?? newId();
    const epoch = input.targetEpoch ?? 1;

    let record: MigrationRecord = {
      migrationId,
      tenantId,
      fromShard,
      toShard,
      state: 'planned',
      epoch,
      usedEpochs: [],
      writeBlocked: false,
      routeCutover: false,
      updatedAt: now(),
    };
    await deps.repo.saveMigration(record);
    await deps.repo.appendEvidence({
      migrationId,
      step: 'planned',
      detail: `planned ${fromShard} -> ${toShard}`,
      at: record.updatedAt,
    });

    // planned -> copying
    record = await advance(deps, record, 'copying', 'bulk copy started');

    // copying -> catching_up
    record = await advance(deps, record, 'catching_up', 'incremental catch-up started');

    // catching_up -> quiescing: acquire exclusive fence, wait for old tx to drain.
    fence = await deps.fence.acquireExclusive(tenantId);
    if (!fence.exclusive) {
      throw new MigrateError('FENCE_NOT_ACQUIRED', 'exclusive fence not granted');
    }
    if (await deps.fence.hasOpenOldTransactions(tenantId)) {
      throw new MigrateError('OLD_TX_STILL_OPEN', 'old transactions still open after fence');
    }
    await deps.fence.engageBarrier(fence);
    record = { ...record, writeBlocked: true, updatedAt: now() };
    await deps.repo.saveMigration(record);
    record = await advance(deps, record, 'quiescing', 'write barrier engaged, old shard blocked');

    // quiescing -> verified: counts + checksum + business total must all match.
    const verification = await deps.verifier.verify({ tenantId, fromShard, toShard });
    assertVerification(verification);
    record = await advance(
      deps,
      record,
      'verified',
      `verified rows=${verification.source.rows} checksum=${verification.source.checksum}`,
    );

    // verified -> cutover: CAS route switch, epoch must not be reused.
    if (record.usedEpochs.includes(record.epoch)) {
      throw new MigrateError('EPOCH_REUSE_FORBIDDEN', `epoch ${record.epoch} already used`);
    }
    const switched = await deps.repo.casSwitchRoute({
      tenantId,
      fromShard,
      toShard,
      expectedEpoch: record.epoch,
      newEpoch: record.epoch,
    });
    if (!switched) {
      throw new MigrateError('CAS_ROUTE_FAILED', 'CAS route switch failed');
    }
    record = {
      ...record,
      routeCutover: true,
      usedEpochs: [...record.usedEpochs, record.epoch],
      updatedAt: now(),
    };
    await deps.repo.saveMigration(record);
    record = await advance(deps, record, 'cutover', 'route switched via CAS');

    // cutover -> observing
    record = await advance(deps, record, 'observing', 'observing new shard');

    // observing -> completed
    record = await advance(deps, record, 'completed', 'migration completed');

    return {
      migrationId: record.migrationId,
      tenantId: record.tenantId,
      state: record.state,
      epoch: record.epoch,
      routeCutover: record.routeCutover,
      writeBlocked: record.writeBlocked,
    };
  } catch (err) {
    if (err instanceof MigrateError) {
      throw err;
    }
    if (err instanceof Error && err.name === 'InvalidTransitionError') {
      throw new MigrateError('MIGRATION_INVALID_TRANSITION', err.message);
    }
    throw new MigrateError('INTERNAL', err instanceof Error ? err.message : 'unknown error');
  } finally {
    if (fence) {
      await deps.fence.release(fence);
    }
    await deps.repo.releaseScopeLock(tenantId);
  }
}

/**
 * Public handler entrypoint for shard.migrate.
 */
export async function migrate(deps: MigrateDeps, rawInput: unknown): Promise<MigrateOutput> {
  const input = validateInput(rawInput);
  return runMigration(deps, input);
}

/**
 * Rollback helper: failed -> rollback_pending -> rolled_back.
 * Used by tests and by operators when a migration must be abandoned.
 */
export async function rollback(
  deps: MigrateDeps,
  migrationId: string,
): Promise<MigrationRecord> {
  if (!isNonEmptyString(migrationId)) {
    throw new MigrateError('INVALID_ARGUMENT', 'migrationId is required');
  }
  const record = await deps.repo.getMigration(migrationId);
  if (!record) {
    throw new MigrateError('MIGRATION_NOT_FOUND', `migration ${migrationId} not found`);
  }
  if (!isMigrationState(record.state)) {
    throw new MigrateError('INTERNAL', 'corrupt migration state');
  }
  if (isTerminal(record.state)) {
    throw new MigrateError(
      'MIGRATION_INVALID_TRANSITION',
      `cannot rollback terminal state ${record.state}`,
    );
  }
  let current = record;
  if (current.state !== 'failed') {
    current = await advance(deps, current, 'failed', 'migration marked failed');
  }
  current = await advance(deps, current, 'rollback_pending', 'rollback requested');
  current = await advance(deps, current, 'rolled_back', 'rollback completed');
  return current;
}
