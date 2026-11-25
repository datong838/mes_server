/**
 * master.team.createDraft —— 班组建立变更草稿
 *
 * 分层（同一文件内，符合任务卡允许写域）：
 *  - handler 入参校验：parseMasterTeamCreateDraftRequest + 断言辅助（INVALID_ARGUMENT）
 *  - 编排：createMasterTeamCreateDraftHandler（鉴权上下文 -> 幂等 -> 引用校验 -> 版本校验 -> 落库）
 *  - repo：TeamMasterDataRepository / InMemoryTeamMasterDataRepository
 */

export const COMMAND_CODE = 'master.team.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const TEAM_OBJECT_TYPE = 'master.team' as const;
export const DRAFT_OBJECT_TYPE = 'master.team.draft' as const;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];
const PAYLOAD_KEYS: readonly string[] = ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'];
const FIELDS_KEYS: readonly string[] = ['siteId', 'departmentId', 'code', 'name'];
const REF_KEYS: readonly string[] = ['id', 'expectedVersion'];

/** 稳定错误码，供上层 RPC 映射到 HTTP/gRPC 状态。 */
export type MasterErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNAUTHENTICATED'
  | 'INTERNAL'
  | 'IDEMPOTENCY_CONFLICT'
  | 'POLICY_REVISION_NOT_FOUND'
  | 'EVIDENCE_REVISION_NOT_ACCESSIBLE'
  | 'DEPENDENCY_SNAPSHOT_NOT_FOUND'
  | 'TARGET_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'TEAM_CODE_CONFLICT';

export class MasterCommandError extends Error {
  readonly code: MasterErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: MasterErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'MasterCommandError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

/* ------------------------------------------------------------------ 契约类型 */

export interface VersionedRef {
  id: string;
  expectedVersion: number;
}

export interface TeamDraftFields {
  siteId: VersionedRef;
  departmentId: VersionedRef;
  code: string;
  name: string;
}

export interface MasterTeamCreateDraftPayload {
  target?: VersionedRef | undefined;
  fields: TeamDraftFields;
  sourceEvidenceRevisionIds: string[];
  policyRevisionId: string;
}

export interface MasterTeamCreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string | undefined;
  dependencySnapshotId?: string | undefined;
  payload: MasterTeamCreateDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface MasterTeamCreateDraftResult {
  draftId: string;
  draftVersion: number;
  changeKind: 'create' | 'amend';
}

export interface MasterTeamCreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: MasterTeamCreateDraftResult;
}

export interface AuthContext {
  tenantId: string;
  principalId: string;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

/* ------------------------------------------------------------------ 入参校验 */

function fail(path: string, message: string): MasterCommandError {
  return new MasterCommandError('INVALID_ARGUMENT', `${path}: ${message}`, { path });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw fail(path, 'must be an object');
  }
  return value;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw fail(`${path}.${key}`, 'is not an allowed property');
    }
  }
}

function requireString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    throw fail(`${path}.${key}`, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    throw fail(`${path}.${key}`, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function requireUuid(obj: Record<string, unknown>, key: string, path: string): string {
  const value = requireString(obj, key, path, 1, 64);
  if (!UUID_PATTERN.test(value)) {
    throw fail(`${path}.${key}`, 'must be a uuid');
  }
  return value;
}

function optionalUuid(obj: Record<string, unknown>, key: string, path: string): string | undefined {
  if (obj[key] === undefined) {
    return undefined;
  }
  return requireUuid(obj, key, path);
}

function requireInteger(obj: Record<string, unknown>, key: string, path: string, minimum: number): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw fail(`${path}.${key}`, 'must be an integer');
  }
  if (value < minimum) {
    throw fail(`${path}.${key}`, `must be >= ${minimum}`);
  }
  return value;
}

function requireBusinessDate(obj: Record<string, unknown>, key: string, path: string): string {
  const value = requireString(obj, key, path, 10, 10);
  if (!DATE_PATTERN.test(value)) {
    throw fail(`${path}.${key}`, 'must be a date in YYYY-MM-DD form');
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw fail(`${path}.${key}`, 'must be a real calendar date');
  }
  return value;
}

function parseVersionedRef(value: unknown, path: string): VersionedRef {
  const obj = assertObject(value, path);
  assertAllowedKeys(obj, REF_KEYS, path);
  return {
    id: requireUuid(obj, 'id', path),
    expectedVersion: requireInteger(obj, 'expectedVersion', path, 1),
  };
}

function parseFields(value: unknown, path: string): TeamDraftFields {
  const obj = assertObject(value, path);
  assertAllowedKeys(obj, FIELDS_KEYS, path);
  return {
    siteId: parseVersionedRef(obj.siteId, `${path}.siteId`),
    departmentId: parseVersionedRef(obj.departmentId, `${path}.departmentId`),
    code: requireString(obj, 'code', path, 1, 64),
    name: requireString(obj, 'name', path, 1, 200),
  };
}

function parseEvidenceIds(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) {
    throw fail(path, 'must be an array');
  }
  const items: unknown[] = value;
  if (items.length < 1 || items.length > 500) {
    throw fail(path, 'must contain between 1 and 500 items');
  }
  return items.map((item, index) => {
    if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
      throw fail(`${path}[${index}]`, 'must be a uuid');
    }
    return item;
  });
}

function parsePayload(value: unknown): MasterTeamCreateDraftPayload {
  const obj = assertObject(value, 'payload');
  assertAllowedKeys(obj, PAYLOAD_KEYS, 'payload');

  const payload: MasterTeamCreateDraftPayload = {
    fields: parseFields(obj.fields, 'payload.fields'),
    sourceEvidenceRevisionIds: parseEvidenceIds(obj.sourceEvidenceRevisionIds, 'payload.sourceEvidenceRevisionIds'),
    policyRevisionId: requireUuid(obj, 'policyRevisionId', 'payload'),
  };
  if (obj.target !== undefined) {
    payload.target = parseVersionedRef(obj.target, 'payload.target');
  }
  return payload;
}

/** 严格按冻结 schema 校验请求，未知属性一律拒绝（additionalProperties: false）。 */
export function parseMasterTeamCreateDraftRequest(input: unknown): MasterTeamCreateDraftRequest {
  const obj = assertObject(input, '$');
  assertAllowedKeys(obj, REQUEST_KEYS, '$');

  const { schemaVersion } = obj;
  if (schemaVersion !== SCHEMA_VERSION) {
    throw fail('$.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const request: MasterTeamCreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: requireString(obj, 'idempotencyKey', '$', 1, 128),
    businessDate: requireBusinessDate(obj, 'businessDate', '$'),
    reason: requireString(obj, 'reason', '$', 1, 2000),
    payload: parsePayload(obj.payload),
  };

  const approvalRef = optionalUuid(obj, 'approvalRef', '$');
  if (approvalRef !== undefined) {
    request.approvalRef = approvalRef;
  }
  const dependencySnapshotId = optionalUuid(obj, 'dependencySnapshotId', '$');
  if (dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = dependencySnapshotId;
  }
  return request;
}

/* ------------------------------------------------------------------ repo 层 */

export interface DraftRecord {
  draftId: string;
  tenantId: string;
  draftVersion: number;
  changeKind: 'create' | 'amend';
  businessDate: string;
  reason: string;
  code: string;
  name: string;
  policyRevisionId: string;
  sourceEvidenceRevisionIds: string[];
  createdAt: string;
  approvalRef?: string | undefined;
  dependencySnapshotId?: string | undefined;
  targetObjectId?: string | undefined;
}

export interface StoredCommand {
  tenantId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  receipt: CommandReceipt;
  result: MasterTeamCreateDraftResult;
}

export interface PersistDraftCommand {
  tenantId: string;
  principalId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  businessDate: string;
  reason: string;
  changeKind: 'create' | 'amend';
  fields: TeamDraftFields;
  sourceEvidenceRevisionIds: string[];
  policyRevisionId: string;
  receiptId: string;
  draftId: string;
  completedAt: string;
  target?: VersionedRef | undefined;
  approvalRef?: string | undefined;
  dependencySnapshotId?: string | undefined;
}

export interface TeamMasterDataRepository {
  findCommand(tenantId: string, idempotencyKey: string): Promise<StoredCommand | undefined>;
  hasPolicyRevision(tenantId: string, policyRevisionId: string): Promise<boolean>;
  listAccessibleEvidenceRevisions(tenantId: string, revisionIds: readonly string[]): Promise<string[]>;
  hasDependencySnapshot(tenantId: string, snapshotId: string): Promise<boolean>;
  getTeamVersion(tenantId: string, teamObjectId: string): Promise<number | undefined>;
  findTeamByCode(tenantId: string, code: string): Promise<{ objectId: string; version: number } | undefined>;
  persistDraft(command: PersistDraftCommand): Promise<StoredCommand>;
}

export interface InMemoryMasterSeed {
  teams?: ReadonlyArray<{ tenantId: string; objectId: string; code: string; version: number }>;
  policyRevisions?: ReadonlyArray<{ tenantId: string; policyRevisionId: string }>;
  evidenceRevisions?: ReadonlyArray<{ tenantId: string; revisionId: string }>;
  dependencySnapshots?: ReadonlyArray<{ tenantId: string; snapshotId: string }>;
}

interface TeamRecord {
  tenantId: string;
  objectId: string;
  code: string;
  version: number;
}

function scopedKey(tenantId: string, id: string): string {
  return `${tenantId}\u0000${id}`;
}

export class InMemoryTeamMasterDataRepository implements TeamMasterDataRepository {
  private readonly commands = new Map<string, StoredCommand>();
  private readonly teams = new Map<string, TeamRecord>();
  private readonly policies = new Set<string>();
  private readonly evidence = new Set<string>();
  private readonly snapshots = new Set<string>();
  private readonly drafts = new Map<string, DraftRecord>();

  constructor(seed: InMemoryMasterSeed = {}) {
    for (const team of seed.teams ?? []) {
      this.teams.set(scopedKey(team.tenantId, team.objectId), { ...team });
    }
    for (const policy of seed.policyRevisions ?? []) {
      this.policies.add(scopedKey(policy.tenantId, policy.policyRevisionId));
    }
    for (const revision of seed.evidenceRevisions ?? []) {
      this.evidence.add(scopedKey(revision.tenantId, revision.revisionId));
    }
    for (const snapshot of seed.dependencySnapshots ?? []) {
      this.snapshots.add(scopedKey(snapshot.tenantId, snapshot.snapshotId));
    }
  }

  async findCommand(tenantId: string, idempotencyKey: string): Promise<StoredCommand | undefined> {
    return this.commands.get(scopedKey(tenantId, idempotencyKey));
  }

  async hasPolicyRevision(tenantId: string, policyRevisionId: string): Promise<boolean> {
    return this.policies.has(scopedKey(tenantId, policyRevisionId));
  }

  async listAccessibleEvidenceRevisions(tenantId: string, revisionIds: readonly string[]): Promise<string[]> {
    return revisionIds.filter((revisionId) => this.evidence.has(scopedKey(tenantId, revisionId)));
  }

  async hasDependencySnapshot(tenantId: string, snapshotId: string): Promise<boolean> {
    return this.snapshots.has(scopedKey(tenantId, snapshotId));
  }

  async getTeamVersion(tenantId: string, teamObjectId: string): Promise<number | undefined> {
    return this.teams.get(scopedKey(tenantId, teamObjectId))?.version;
  }

  async findTeamByCode(tenantId: string, code: string): Promise<{ objectId: string; version: number } | undefined> {
    for (const team of this.teams.values()) {
      if (team.tenantId === tenantId && team.code === code) {
        return { objectId: team.objectId, version: team.version };
      }
    }
    return undefined;
  }

  findDraft(draftId: string): DraftRecord | undefined {
    return this.drafts.get(draftId);
  }

  async persistDraft(command: PersistDraftCommand): Promise<StoredCommand> {
    const key = scopedKey(command.tenantId, command.idempotencyKey);
    const existing = this.commands.get(key);
    if (existing !== undefined) {
      if (existing.requestFingerprint !== command.requestFingerprint) {
        throw new MasterCommandError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with a different payload',
          { idempotencyKey: command.idempotencyKey },
        );
      }
      return existing;
    }

    const draftVersion = command.changeKind === 'create' ? 1 : (command.target?.expectedVersion ?? 0) + 1;
    const affectedObjects: AffectedObject[] = [
      { objectType: DRAFT_OBJECT_TYPE, objectId: command.draftId, version: draftVersion },
    ];

    if (command.changeKind === 'amend') {
      const target = command.target;
      if (target === undefined) {
        throw new MasterCommandError('INVALID_ARGUMENT', 'amend draft requires a target reference');
      }
      const team = this.teams.get(scopedKey(command.tenantId, target.id));
      if (team === undefined) {
        throw new MasterCommandError('TARGET_NOT_FOUND', 'target team not found', { objectId: target.id });
      }
      if (team.version !== target.expectedVersion) {
        throw new MasterCommandError('VERSION_CONFLICT', 'target version changed since read', {
          objectId: target.id,
          expectedVersion: target.expectedVersion,
          actualVersion: team.version,
        });
      }
      team.version += 1;
      affectedObjects.push({ objectType: TEAM_OBJECT_TYPE, objectId: team.objectId, version: team.version });
    } else {
      const duplicate = await this.findTeamByCode(command.tenantId, command.fields.code);
      if (duplicate !== undefined) {
        throw new MasterCommandError('TEAM_CODE_CONFLICT', 'team code already exists', {
          code: command.fields.code,
          objectId: duplicate.objectId,
        });
      }
    }

    const draft: DraftRecord = {
      draftId: command.draftId,
      tenantId: command.tenantId,
      draftVersion,
      changeKind: command.changeKind,
      businessDate: command.businessDate,
      reason: command.reason,
      code: command.fields.code,
      name: command.fields.name,
      policyRevisionId: command.policyRevisionId,
      sourceEvidenceRevisionIds: [...command.sourceEvidenceRevisionIds],
      createdAt: command.completedAt,
    };
    if (command.approvalRef !== undefined) {
      draft.approvalRef = command.approvalRef;
    }
    if (command.dependencySnapshotId !== undefined) {
      draft.dependencySnapshotId = command.dependencySnapshotId;
    }
    if (command.target !== undefined) {
      draft.targetObjectId = command.target.id;
    }
    this.drafts.set(draft.draftId, draft);

    const receipt: CommandReceipt = {
      receiptId: command.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: command.idempotencyKey,
      resultKind: 'draft',
      completedAt: command.completedAt,
      replayed: false,
      affectedObjects,
    };
    const result: MasterTeamCreateDraftResult = {
      draftId: command.draftId,
      draftVersion,
      changeKind: command.changeKind,
    };
    const stored: StoredCommand = {
      tenantId: command.tenantId,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint: command.requestFingerprint,
      receipt,
      result,
    };
    this.commands.set(key, stored);
    return stored;
  }
}

/* ------------------------------------------------------------------ handler 层 */

function toIsoDateTime(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new MasterCommandError('INTERNAL', 'clock returned an invalid date');
  }
  return date.toISOString();
}

/** 同一幂等键下判定“是否同一命令”：字段顺序固定，避免 JSON 键序抖动。 */
function buildFingerprint(tenantId: string, request: MasterTeamCreateDraftRequest): string {
  const { fields } = request.payload;
  const target = request.payload.target;
  return JSON.stringify([
    tenantId,
    request.schemaVersion,
    request.businessDate,
    request.reason,
    request.approvalRef ?? null,
    request.dependencySnapshotId ?? null,
    target === undefined ? null : [target.id, target.expectedVersion],
    [fields.siteId.id, fields.siteId.expectedVersion],
    [fields.departmentId.id, fields.departmentId.expectedVersion],
    fields.code,
    fields.name,
    request.payload.sourceEvidenceRevisionIds,
    request.payload.policyRevisionId,
  ]);
}

export interface MasterTeamCreateDraftDeps {
  repo: TeamMasterDataRepository;
  clock: Clock;
  ids: IdGenerator;
}

export type MasterTeamCreateDraftHandler = (
  ctx: AuthContext,
  input: unknown,
) => Promise<MasterTeamCreateDraftResponse>;

export function createMasterTeamCreateDraftHandler(
  deps: MasterTeamCreateDraftDeps,
): MasterTeamCreateDraftHandler {
  const { repo, clock, ids } = deps;

  return async function masterTeamCreateDraft(ctx, input) {
    // 1. 鉴权上下文（tenant 由服务端会话给出，绝不信客户端字段）
    if (
      ctx === undefined ||
      ctx === null ||
      typeof ctx.tenantId !== 'string' ||
      ctx.tenantId.length === 0 ||
      typeof ctx.principalId !== 'string' ||
      ctx.principalId.length === 0
    ) {
      throw new MasterCommandError('UNAUTHENTICATED', 'tenant/principal context is required');
    }

    // 2. 入参校验
    const request = parseMasterTeamCreateDraftRequest(input);
    const fingerprint = buildFingerprint(ctx.tenantId, request);

    // 3. 幂等短路
    const existing = await repo.findCommand(ctx.tenantId, request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestFingerprint !== fingerprint) {
        throw new MasterCommandError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with a different payload',
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return {
        status: 'completed',
        receipt: { ...existing.receipt, replayed: true },
        result: existing.result,
      };
    }

    // 4. 引用校验（策略修订 / 证据文件访问范围 / 跨对象快照）
    if (!(await repo.hasPolicyRevision(ctx.tenantId, request.payload.policyRevisionId))) {
      throw new MasterCommandError('POLICY_REVISION_NOT_FOUND', 'policy revision is unknown or revoked', {
        policyRevisionId: request.payload.policyRevisionId,
      });
    }

    const accessible = await repo.listAccessibleEvidenceRevisions(
      ctx.tenantId,
      request.payload.sourceEvidenceRevisionIds,
    );
    const accessibleSet = new Set(accessible);
    const missingEvidence = request.payload.sourceEvidenceRevisionIds.filter(
      (revisionId) => !accessibleSet.has(revisionId),
    );
    if (missingEvidence.length > 0) {
      throw new MasterCommandError(
        'EVIDENCE_REVISION_NOT_ACCESSIBLE',
        'evidence revisions are missing or outside the caller scope',
        { missingEvidence },
      );
    }

    if (
      request.dependencySnapshotId !== undefined &&
      !(await repo.hasDependencySnapshot(ctx.tenantId, request.dependencySnapshotId))
    ) {
      throw new MasterCommandError('DEPENDENCY_SNAPSHOT_NOT_FOUND', 'dependency snapshot is unknown', {
        dependencySnapshotId: request.dependencySnapshotId,
      });
    }

    // 5. changeKind：target 有无决定 create / amend
    const target = request.payload.target;
    if (target !== undefined) {
      const actualVersion = await repo.getTeamVersion(ctx.tenantId, target.id);
      if (actualVersion === undefined) {
        throw new MasterCommandError('TARGET_NOT_FOUND', 'target team not found', { objectId: target.id });
      }
      if (actualVersion !== target.expectedVersion) {
        throw new MasterCommandError('VERSION_CONFLICT', 'target version changed since read', {
          objectId: target.id,
          expectedVersion: target.expectedVersion,
          actualVersion,
        });
      }
    } else {
      const duplicate = await repo.findTeamByCode(ctx.tenantId, request.payload.fields.code);
      if (duplicate !== undefined) {
        throw new MasterCommandError('TEAM_CODE_CONFLICT', 'team code already exists', {
          code: request.payload.fields.code,
          objectId: duplicate.objectId,
        });
      }
    }

    // 6. 落库（草稿 + 回执，原子）
    const command: PersistDraftCommand = {
      tenantId: ctx.tenantId,
      principalId: ctx.principalId,
      idempotencyKey: request.idempotencyKey,
      requestFingerprint: fingerprint,
      businessDate: request.businessDate,
      reason: request.reason,
      changeKind: target === undefined ? 'create' : 'amend',
      fields: request.payload.fields,
      sourceEvidenceRevisionIds: [...request.payload.sourceEvidenceRevisionIds],
      policyRevisionId: request.payload.policyRevisionId,
      receiptId: ids.next(),
      draftId: ids.next(),
      completedAt: toIsoDateTime(clock.now()),
    };
    if (target !== undefined) {
      command.target = target;
    }
    if (request.approvalRef !== undefined) {
      command.approvalRef = request.approvalRef;
    }
    if (request.dependencySnapshotId !== undefined) {
      command.dependencySnapshotId = request.dependencySnapshotId;
    }

    const stored = await repo.persistDraft(command);
    return { status: 'completed', receipt: stored.receipt, result: stored.result };
  };
}
