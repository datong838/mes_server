import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  nonconformanceId: string;
  idempotencyKey: string;
  expectedRevision: number;
  patch: {
    title?: string;
    description?: string;
    severity?: 'minor' | 'major' | 'critical';
    disposition?: 'rework' | 'scrap' | 'use-as-is' | 'return-to-supplier';
  };
  actor: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  nonconformanceId: string;
  revision: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IMMUTABLE_STATE'
  | 'IDEMPOTENCY_MISMATCH';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult = { ok: true; value: ReviseDraftResponse } | HandlerError;

export interface NonconformanceRecord {
  id: string;
  revision: number;
  status: 'draft' | 'submitted' | 'closed';
  title: string;
  description: string;
  severity: 'minor' | 'major' | 'critical';
  disposition: 'rework' | 'scrap' | 'use-as-is' | 'return-to-supplier';
  updatedAt: string;
}

export interface NonconformanceRepo {
  findById(id: string): Promise<NonconformanceRecord | undefined>;
  save(record: NonconformanceRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined>;
  save(key: string, response: ReviseDraftResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  nonconformanceRepo: NonconformanceRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: () => string;
}

const SEVERITIES = ['minor', 'major', 'critical'] as const;
const DISPOSITIONS = ['rework', 'scrap', 'use-as-is', 'return-to-supplier'] as const;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateRequest(raw: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const { nonconformanceId, idempotencyKey, expectedRevision, patch, actor } = raw;
  if (!isNonEmptyString(nonconformanceId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'nonconformanceId is required', details: { field: 'nonconformanceId' } };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required', details: { field: 'idempotencyKey' } };
  }
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer', details: { field: 'expectedRevision' } };
  }
  if (!isNonEmptyString(actor)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'actor is required', details: { field: 'actor' } };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object', details: { field: 'patch' } };
  }
  const allowedKeys = ['title', 'description', 'severity', 'disposition'];
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.includes(key)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `patch contains unsupported field: ${key}`, details: { field: `patch.${key}` } };
    }
  }
  if (patch.title !== undefined && (!isNonEmptyString(patch.title) || patch.title.length > 200)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.title must be a non-empty string of at most 200 chars', details: { field: 'patch.title' } };
  }
  if (patch.description !== undefined && (!isNonEmptyString(patch.description) || patch.description.length > 5000)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.description must be a non-empty string of at most 5000 chars', details: { field: 'patch.description' } };
  }
  if (patch.severity !== undefined && !SEVERITIES.includes(patch.severity as (typeof SEVERITIES)[number])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `patch.severity must be one of ${SEVERITIES.join(', ')}`, details: { field: 'patch.severity' } };
  }
  if (patch.disposition !== undefined && !DISPOSITIONS.includes(patch.disposition as (typeof DISPOSITIONS)[number])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `patch.disposition must be one of ${DISPOSITIONS.join(', ')}`, details: { field: 'patch.disposition' } };
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field', details: { field: 'patch' } };
  }
  return {
    ok: true,
    value: {
      nonconformanceId,
      idempotencyKey,
      expectedRevision,
      patch: {
        title: patch.title as string | undefined,
        description: patch.description as string | undefined,
        severity: patch.severity as ReviseDraftRequest['patch']['severity'],
        disposition: patch.disposition as ReviseDraftRequest['patch']['disposition'],
      },
      actor,
    },
  };
}

function applyPatch(record: NonconformanceRecord, patch: ReviseDraftRequest['patch']): NonconformanceRecord {
  return {
    ...record,
    title: patch.title ?? record.title,
    description: patch.description ?? record.description,
    severity: patch.severity ?? record.severity,
    disposition: patch.disposition ?? record.disposition,
  };
}

function isSamePatch(record: NonconformanceRecord, patch: ReviseDraftRequest['patch']): boolean {
  if (patch.title !== undefined && patch.title !== record.title) return false;
  if (patch.description !== undefined && patch.description !== record.description) return false;
  if (patch.severity !== undefined && patch.severity !== record.severity) return false;
  if (patch.disposition !== undefined && patch.disposition !== record.disposition) return false;
  return true;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function handler(raw: unknown): Promise<HandlerResult> {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.nonconformanceId !== req.nonconformanceId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_MISMATCH',
          message: 'idempotencyKey already used for a different nonconformance',
          details: { idempotencyKey: req.idempotencyKey },
        };
      }
      return { ok: true, value: existingReceipt };
    }

    const record = await deps.nonconformanceRepo.findById(req.nonconformanceId);
    if (!record) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: 'nonconformance not found',
        details: { nonconformanceId: req.nonconformanceId },
      };
    }
    if (record.status !== 'draft') {
      return {
        ok: false,
        code: 'IMMUTABLE_STATE',
        message: `nonconformance in status '${record.status}' cannot be revised`,
        details: { nonconformanceId: record.id, status: record.status },
      };
    }
    if (record.revision !== req.expectedRevision) {
      return {
        ok: false,
        code: 'REVISION_CONFLICT',
        message: 'expectedRevision does not match current revision',
        details: { expectedRevision: req.expectedRevision, currentRevision: record.revision },
      };
    }

    const now = deps.clock.now();
    const revisedAt = now.toISOString();
    const unchanged = isSamePatch(record, req.patch);
    const nextRevision = unchanged ? record.revision : record.revision + 1;

    if (!unchanged) {
      const updated = applyPatch(record, req.patch);
      await deps.nonconformanceRepo.save({ ...updated, revision: nextRevision, updatedAt: revisedAt });
    }

    const response: ReviseDraftResponse = {
      receiptId: deps.idGenerator(),
      idempotencyKey: req.idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      nonconformanceId: record.id,
      revision: nextRevision,
      revisedAt,
    };
    await deps.receiptRepo.save(req.idempotencyKey, response);
    return { ok: true, value: response };
  };
}

export function createInMemoryDeps(seed: NonconformanceRecord[] = []): HandlerDeps {
  const records = new Map<string, NonconformanceRecord>();
  for (const r of seed) records.set(r.id, { ...r });
  const receipts = new Map<string, ReviseDraftResponse>();
  return {
    nonconformanceRepo: {
      async findById(id) {
        const found = records.get(id);
        return found ? { ...found } : undefined;
      },
      async save(record) {
        records.set(record.id, { ...record });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key) {
        const found = receipts.get(key);
        return found ? { ...found } : undefined;
      },
      async save(key, response) {
        receipts.set(key, { ...response });
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: () => randomUUID(),
  };
}
