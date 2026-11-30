import { randomUUID } from 'node:crypto';

export type DraftBundleStatus = 'draft' | 'submitted' | 'withdrawn';

export interface DraftBundleRecord {
  bundleId: string;
  projectId: string;
  status: DraftBundleStatus;
  version: number;
  withdrawnAt: string | null;
  updatedAt: string;
}

export interface WithdrawDraftBundleRequest {
  bundleId: string;
  projectId: string;
  operatorId: string;
  reason?: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}

export interface WithdrawDraftBundleResponse {
  bundleId: string;
  projectId: string;
  status: DraftBundleStatus;
  version: number;
  withdrawnAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface DraftBundleRepo {
  findById(bundleId: string): Promise<DraftBundleRecord | null>;
  findByIdempotencyKey(key: string): Promise<WithdrawDraftBundleResponse | null>;
  saveWithdraw(
    record: DraftBundleRecord,
    idempotencyKey: string | null,
    response: WithdrawDraftBundleResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: DraftBundleRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const BUNDLE_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{2,64}$/;
const OPERATOR_ID_PATTERN = /^[A-Za-z0-9_.:@-]{2,128}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_REASON_LENGTH = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateRequest(raw: unknown): HandlerResult<WithdrawDraftBundleRequest> {
  if (!isPlainObject(raw)) {
    return invalid('request body must be an object');
  }

  const bundleId = raw['bundleId'];
  if (typeof bundleId !== 'string' || !BUNDLE_ID_PATTERN.test(bundleId)) {
    return invalid('bundleId is required and must match /^[A-Za-z0-9_-]{4,64}$/', { field: 'bundleId' });
  }

  const projectId = raw['projectId'];
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
    return invalid('projectId is required and must match /^[A-Za-z0-9_-]{2,64}$/', { field: 'projectId' });
  }

  const operatorId = raw['operatorId'];
  if (typeof operatorId !== 'string' || !OPERATOR_ID_PATTERN.test(operatorId)) {
    return invalid('operatorId is required and must match /^[A-Za-z0-9_.:@-]{2,128}$/', {
      field: 'operatorId',
    });
  }

  let reason: string | undefined;
  if (raw['reason'] !== undefined && raw['reason'] !== null) {
    if (typeof raw['reason'] !== 'string') {
      return invalid('reason must be a string when provided', { field: 'reason' });
    }
    if (raw['reason'].length > MAX_REASON_LENGTH) {
      return invalid(`reason must be at most ${MAX_REASON_LENGTH} characters`, { field: 'reason' });
    }
    reason = raw['reason'];
  }

  let expectedVersion: number | undefined;
  if (raw['expectedVersion'] !== undefined && raw['expectedVersion'] !== null) {
    const v = raw['expectedVersion'];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      return invalid('expectedVersion must be a positive integer when provided', {
        field: 'expectedVersion',
      });
    }
    expectedVersion = v;
  }

  let idempotencyKey: string | undefined;
  if (raw['idempotencyKey'] !== undefined && raw['idempotencyKey'] !== null) {
    const k = raw['idempotencyKey'];
    if (typeof k !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(k)) {
      return invalid('idempotencyKey must match /^[A-Za-z0-9_.:-]{8,128}$/ when provided', {
        field: 'idempotencyKey',
      });
    }
    idempotencyKey = k;
  }

  const request: WithdrawDraftBundleRequest = { bundleId, projectId, operatorId };
  if (reason !== undefined) request.reason = reason;
  if (expectedVersion !== undefined) request.expectedVersion = expectedVersion;
  if (idempotencyKey !== undefined) request.idempotencyKey = idempotencyKey;
  return { ok: true, data: request };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGen: IdGenerator = { next: () => randomUUID() };

export async function withdrawDraftBundle(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<WithdrawDraftBundleResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const clock = deps.clock ?? defaultClock;
  const idGen = deps.idGen ?? defaultIdGen;

  try {
    if (req.idempotencyKey !== undefined) {
      const replay = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
      if (replay !== null) {
        if (replay.bundleId !== req.bundleId || replay.projectId !== req.projectId) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT_STATE',
              message: 'idempotencyKey already used for a different bundle',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, data: { ...replay, idempotentReplay: true } };
      }
    }

    const record = await deps.repo.findById(req.bundleId);
    if (record === null || record.projectId !== req.projectId) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'draft bundle not found',
          details: { bundleId: req.bundleId, projectId: req.projectId },
        },
      };
    }

    if (record.status === 'withdrawn') {
      const withdrawnAt = record.withdrawnAt ?? clock.now().toISOString();
      const response: WithdrawDraftBundleResponse = {
        bundleId: record.bundleId,
        projectId: record.projectId,
        status: 'withdrawn',
        version: record.version,
        withdrawnAt,
        idempotentReplay: true,
      };
      return { ok: true, data: response };
    }

    if (record.status !== 'draft') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT_STATE',
          message: `cannot withdraw bundle in status '${record.status}'`,
          details: { bundleId: record.bundleId, status: record.status },
        },
      };
    }

    if (req.expectedVersion !== undefined && req.expectedVersion !== record.version) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'expectedVersion does not match current bundle version',
          details: { expectedVersion: req.expectedVersion, currentVersion: record.version },
        },
      };
    }

    const nowIso = clock.now().toISOString();
    const updated: DraftBundleRecord = {
      ...record,
      status: 'withdrawn',
      version: record.version + 1,
      withdrawnAt: nowIso,
      updatedAt: nowIso,
    };

    const response: WithdrawDraftBundleResponse = {
      bundleId: updated.bundleId,
      projectId: updated.projectId,
      status: 'withdrawn',
      version: updated.version,
      withdrawnAt: nowIso,
      idempotentReplay: false,
    };

    await deps.repo.saveWithdraw(updated, req.idempotencyKey ?? null, response);
    void idGen;
    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export function createInMemoryDraftBundleRepo(seed: DraftBundleRecord[] = []): DraftBundleRepo {
  const records = new Map<string, DraftBundleRecord>();
  for (const r of seed) {
    records.set(r.bundleId, { ...r });
  }
  const idempotency = new Map<string, WithdrawDraftBundleResponse>();

  return {
    async findById(bundleId: string): Promise<DraftBundleRecord | null> {
      const found = records.get(bundleId);
      return found ? { ...found } : null;
    },
    async findByIdempotencyKey(key: string): Promise<WithdrawDraftBundleResponse | null> {
      const found = idempotency.get(key);
      return found ? { ...found } : null;
    },
    async saveWithdraw(
      record: DraftBundleRecord,
      idempotencyKey: string | null,
      response: WithdrawDraftBundleResponse,
    ): Promise<void> {
      records.set(record.bundleId, { ...record });
      if (idempotencyKey !== null) {
        idempotency.set(idempotencyKey, { ...response });
      }
    },
  };
}
