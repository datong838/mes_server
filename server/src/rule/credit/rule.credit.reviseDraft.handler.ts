import { randomUUID } from 'node:crypto';

export type ResultKind = 'ok' | 'error';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  patch: Record<string, unknown>;
  expectedVersion?: number;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId?: string;
  version?: number;
  errorCode?: string;
  message?: string;
}

export interface DraftRecord {
  draftId: string;
  version: number;
  payload: Record<string, unknown>;
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ReviseDraftResponse | undefined>;
  set(key: string, response: ReviseDraftResponse): Promise<void>;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, DraftRecord>();

  async findById(draftId: string): Promise<DraftRecord | undefined> {
    const found = this.store.get(draftId);
    return found ? { ...found, payload: { ...found.payload } } : undefined;
  }

  async save(record: DraftRecord): Promise<void> {
    this.store.set(record.draftId, { ...record, payload: { ...record.payload } });
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, ReviseDraftResponse>();

  async get(key: string): Promise<ReviseDraftResponse | undefined> {
    const found = this.store.get(key);
    return found ? { ...found } : undefined;
  }

  async set(key: string, response: ReviseDraftResponse): Promise<void> {
    this.store.set(key, { ...response });
  }
}

export interface HandlerDeps {
  repo: DraftRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

export const ERROR_CODES = {
  INVALID_REQUEST: 'INVALID_REQUEST',
  DRAFT_NOT_FOUND: 'DRAFT_NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(req: unknown): { ok: true; value: ReviseDraftRequest } | { ok: false; message: string } {
  if (!isPlainObject(req)) {
    return { ok: false, message: 'request must be an object' };
  }
  const draftId = req['draftId'];
  if (typeof draftId !== 'string' || draftId.trim().length === 0) {
    return { ok: false, message: 'draftId is required and must be a non-empty string' };
  }
  const idempotencyKey = req['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    return { ok: false, message: 'idempotencyKey is required and must be a non-empty string' };
  }
  const patch = req['patch'];
  if (!isPlainObject(patch)) {
    return { ok: false, message: 'patch is required and must be an object' };
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, message: 'patch must contain at least one field' };
  }
  const expectedVersionRaw = req['expectedVersion'];
  let expectedVersion: number | undefined;
  if (expectedVersionRaw !== undefined) {
    if (typeof expectedVersionRaw !== 'number' || !Number.isInteger(expectedVersionRaw) || expectedVersionRaw < 1) {
      return { ok: false, message: 'expectedVersion must be a positive integer when provided' };
    }
    expectedVersion = expectedVersionRaw;
  }
  const value: ReviseDraftRequest = { draftId, idempotencyKey, patch };
  if (expectedVersion !== undefined) {
    value.expectedVersion = expectedVersion;
  }
  return { ok: true, value };
}

function errorResponse(idempotencyKey: string, errorCode: ErrorCode, message: string, receiptId: string): ReviseDraftResponse {
  return { receiptId, idempotencyKey, resultKind: 'error', errorCode, message };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<ReviseDraftResponse> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return errorResponse('', ERROR_CODES.INVALID_REQUEST, validated.message, newId());
    }
    const input = validated.value;

    const cached = await deps.idempotency.get(input.idempotencyKey);
    if (cached) {
      return { ...cached };
    }

    try {
      const existing = await deps.repo.findById(input.draftId);
      if (!existing) {
        const resp = errorResponse(input.idempotencyKey, ERROR_CODES.DRAFT_NOT_FOUND, `draft ${input.draftId} not found`, newId());
        await deps.idempotency.set(input.idempotencyKey, resp);
        return resp;
      }

      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        const resp = errorResponse(
          input.idempotencyKey,
          ERROR_CODES.VERSION_CONFLICT,
          `expected version ${input.expectedVersion} but found ${existing.version}`,
          newId(),
        );
        await deps.idempotency.set(input.idempotencyKey, resp);
        return resp;
      }

      const updated: DraftRecord = {
        draftId: existing.draftId,
        version: existing.version + 1,
        payload: { ...existing.payload, ...input.patch },
        updatedAt: now().toISOString(),
      };
      await deps.repo.save(updated);

      const resp: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey: input.idempotencyKey,
        resultKind: 'ok',
        draftId: updated.draftId,
        version: updated.version,
      };
      await deps.idempotency.set(input.idempotencyKey, resp);
      return resp;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return errorResponse(input.idempotencyKey, ERROR_CODES.INTERNAL_ERROR, message, newId());
    }
  };
}

export type ReviseDraftHandler = ReturnType<typeof createReviseDraftHandler>;
