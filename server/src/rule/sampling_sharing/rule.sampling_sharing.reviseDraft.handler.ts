import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    samplingPlanId?: string;
    sharingScope?: 'internal' | 'partner' | 'public';
    sampleSize?: number;
    remark?: string;
  };
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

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
  version: number;
  samplingPlanId: string;
  sharingScope: 'internal' | 'partner' | 'public';
  sampleSize: number;
  remark: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | undefined>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: () => string;
}

const SHARING_SCOPES = ['internal', 'partner', 'public'] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isPositiveInteger(raw.expectedVersion)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (typeof raw.patch !== 'object' || raw.patch === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }

  const rawPatch = raw.patch as Record<string, unknown>;
  const patch: ReviseDraftRequest['patch'] = {};

  if (rawPatch.samplingPlanId !== undefined) {
    if (!isNonEmptyString(rawPatch.samplingPlanId)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.samplingPlanId must be a non-empty string' };
    }
    patch.samplingPlanId = rawPatch.samplingPlanId;
  }
  if (rawPatch.sharingScope !== undefined) {
    if (
      typeof rawPatch.sharingScope !== 'string' ||
      !(SHARING_SCOPES as readonly string[]).includes(rawPatch.sharingScope)
    ) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.sharingScope is invalid' };
    }
    patch.sharingScope = rawPatch.sharingScope as ReviseDraftRequest['patch']['sharingScope'];
  }
  if (rawPatch.sampleSize !== undefined) {
    if (!isPositiveInteger(rawPatch.sampleSize)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.sampleSize must be a positive integer' };
    }
    patch.sampleSize = rawPatch.sampleSize;
  }
  if (rawPatch.remark !== undefined) {
    if (typeof rawPatch.remark !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.remark must be a string' };
    }
    patch.remark = rawPatch.remark;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }

  return {
    ok: true,
    value: {
      draftId: raw.draftId,
      idempotencyKey: raw.idempotencyKey,
      expectedVersion: raw.expectedVersion,
      patch,
      operatorId: raw.operatorId,
    },
  };
}

function fingerprint(req: ReviseDraftRequest): string {
  const normalizedPatch: Record<string, unknown> = {};
  for (const key of Object.keys(req.patch).sort()) {
    normalizedPatch[key] = (req.patch as Record<string, unknown>)[key];
  }
  return JSON.stringify({
    draftId: req.draftId,
    expectedVersion: req.expectedVersion,
    operatorId: req.operatorId,
    patch: normalizedPatch,
  });
}

function applyPatch(record: DraftRecord, patch: ReviseDraftRequest['patch']): DraftRecord {
  return {
    draftId: record.draftId,
    version: record.version,
    samplingPlanId: patch.samplingPlanId ?? record.samplingPlanId,
    sharingScope: patch.sharingScope ?? record.sharingScope,
    sampleSize: patch.sampleSize ?? record.sampleSize,
    remark: patch.remark ?? record.remark,
    updatedAt: record.updatedAt,
  };
}

function isSameContent(a: DraftRecord, b: DraftRecord): boolean {
  return (
    a.samplingPlanId === b.samplingPlanId &&
    a.sharingScope === b.sharingScope &&
    a.sampleSize === b.sampleSize &&
    a.remark === b.remark
  );
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function handler(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    try {
      const requestFingerprint = fingerprint(req);
      const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint) {
          return {
            ok: false,
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different payload',
          };
        }
        return { ok: true, data: existing.response };
      }

      const draft = await deps.draftRepo.findById(req.draftId);
      if (!draft) {
        return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` };
      }
      if (draft.version !== req.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: `expected version ${req.expectedVersion} but current is ${draft.version}`,
        };
      }

      const patched = applyPatch(draft, req.patch);
      const unchanged = isSameContent(draft, patched);
      const now = deps.clock.now();
      const revisedAt = now.toISOString();

      let nextVersion = draft.version;
      if (!unchanged) {
        nextVersion = draft.version + 1;
        await deps.draftRepo.save({
          ...patched,
          version: nextVersion,
          updatedAt: revisedAt,
        });
      }

      const response: ReviseDraftResponse = {
        receiptId: deps.idGenerator(),
        idempotencyKey: req.idempotencyKey,
        resultKind: unchanged ? 'unchanged' : 'revised',
        draftId: draft.draftId,
        version: nextVersion,
        revisedAt,
      };

      await deps.idempotencyRepo.save({
        idempotencyKey: req.idempotencyKey,
        requestFingerprint,
        response,
      });

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    draftRepo: {
      async findById(draftId: string): Promise<DraftRecord | undefined> {
        const found = drafts.get(draftId);
        return found ? { ...found } : undefined;
      },
      async save(record: DraftRecord): Promise<void> {
        drafts.set(record.draftId, { ...record });
      },
    },
    idempotencyRepo: {
      async find(key: string): Promise<IdempotencyRecord | undefined> {
        const found = idempotency.get(key);
        return found ? { ...found, response: { ...found.response } } : undefined;
      },
      async save(record: IdempotencyRecord): Promise<void> {
        idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
      },
    },
    clock: { now: () => new Date() },
    idGenerator: () => randomUUID(),
  };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());

export default handler;
