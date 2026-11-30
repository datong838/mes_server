import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft_revised' | 'draft_unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedRevision: number;
  patch: {
    applicabilityScope?: string;
    qualityGateRef?: string;
    notes?: string;
  };
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  appliedFields: string[];
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  draftId: string;
  revision: number;
  applicabilityScope: string;
  qualityGateRef: string;
  notes: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface DraftRepo {
  findById(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface IdempotencyRepo {
  find(key: string): IdempotencyRecord | undefined;
  save(record: IdempotencyRecord): void;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const PATCHABLE_FIELDS = ['applicabilityScope', 'qualityGateRef', 'notes'] as const;
type PatchableField = (typeof PATCHABLE_FIELDS)[number];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function fingerprint(req: ReviseDraftRequest): string {
  const patch = req.patch;
  const normalized = {
    draftId: req.draftId,
    expectedRevision: req.expectedRevision,
    operatorId: req.operatorId,
    applicabilityScope: patch.applicabilityScope ?? null,
    qualityGateRef: patch.qualityGateRef ?? null,
    notes: patch.notes ?? null,
  };
  return JSON.stringify(normalized);
}

interface ValidatedInput {
  draftId: string;
  idempotencyKey: string;
  expectedRevision: number;
  operatorId: string;
  patch: Partial<Record<PatchableField, string>>;
}

function validate(raw: unknown): { ok: true; value: ValidatedInput } | HandlerError {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const draftId = raw['draftId'];
  if (!isNonEmptyString(draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required and must be a non-empty string');
  }
  const idempotencyKey = raw['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must be a non-empty string');
  }
  const operatorId = raw['operatorId'];
  if (!isNonEmptyString(operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required and must be a non-empty string');
  }
  const expectedRevision = raw['expectedRevision'];
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
  }
  const rawPatch = raw['patch'];
  if (!isPlainObject(rawPatch)) {
    return fail('INVALID_ARGUMENT', 'patch is required and must be an object');
  }
  const patch: Partial<Record<PatchableField, string>> = {};
  let patchFieldCount = 0;
  for (const field of PATCHABLE_FIELDS) {
    const value = rawPatch[field];
    if (value === undefined) {
      continue;
    }
    if (!isNonEmptyString(value)) {
      return fail('INVALID_ARGUMENT', `patch.${field} must be a non-empty string when provided`);
    }
    patch[field] = value;
    patchFieldCount += 1;
  }
  if (patchFieldCount === 0) {
    return fail('INVALID_ARGUMENT', 'patch must contain at least one of applicabilityScope, qualityGateRef, notes');
  }
  return {
    ok: true,
    value: { draftId, idempotencyKey, expectedRevision, operatorId, patch },
  };
}

function applyPatch(draft: DraftRecord, patch: Partial<Record<PatchableField, string>>): {
  next: DraftRecord;
  appliedFields: string[];
} {
  const next: DraftRecord = { ...draft };
  const appliedFields: string[] = [];
  for (const field of PATCHABLE_FIELDS) {
    const value = patch[field];
    if (value === undefined) {
      continue;
    }
    if (next[field] !== value) {
      next[field] = value;
      appliedFields.push(field);
    }
  }
  return { next, appliedFields };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return function handler(rawReq: unknown): HandlerResult {
    const validated = validate(rawReq);
    if (!validated.ok) {    // 修：原来是 'ok' in x（成功也返回，逻辑反了）
      return validated;
    }
    const input = validated.value;
    const req: ReviseDraftRequest = {
      draftId: input.draftId,
      idempotencyKey: input.idempotencyKey,
      expectedRevision: input.expectedRevision,
      operatorId: input.operatorId,
      patch: input.patch,
    };

    const existing = deps.idempotencyRepo.find(input.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint(req)) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with a different payload');
      }
      return { ok: true, data: existing.response };
    }

    const draft = deps.draftRepo.findById(input.draftId);
    if (!draft) {
      return fail('DRAFT_NOT_FOUND', `draft ${input.draftId} not found`);
    }
    if (draft.revision !== input.expectedRevision) {
      return fail(
        'REVISION_CONFLICT',
        `expected revision ${input.expectedRevision} but current revision is ${draft.revision}`,
      );
    }

    const { next, appliedFields } = applyPatch(draft, input.patch);
    const revisedAt = deps.clock.now().toISOString();
    const resultKind: ResultKind = appliedFields.length > 0 ? 'draft_revised' : 'draft_unchanged';
    const nextRevision = appliedFields.length > 0 ? draft.revision + 1 : draft.revision;
    const saved: DraftRecord = { ...next, revision: nextRevision, updatedAt: revisedAt };
    deps.draftRepo.save(saved);

    const response: ReviseDraftResponse = {
      receiptId: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      resultKind,
      draftId: saved.draftId,
      revision: saved.revision,
      appliedFields,
      revisedAt,
    };
    deps.idempotencyRepo.save({
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: fingerprint(req),
      response,
    });
    return { ok: true, data: response };
  };
}

export function createInMemoryDeps(seed: DraftRecord[] = []): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.draftId, { ...d });
  }
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    draftRepo: {
      findById: (draftId) => {
        const found = drafts.get(draftId);
        return found ? { ...found } : undefined;
      },
      save: (record) => {
        drafts.set(record.draftId, { ...record });
      },
    },
    idempotencyRepo: {
      find: (key) => {
        const found = idempotency.get(key);
        return found ? { ...found, response: { ...found.response } } : undefined;
      },
      save: (record) => {
        idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
  };
}
