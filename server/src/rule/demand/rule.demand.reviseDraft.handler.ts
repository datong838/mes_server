import { randomUUID } from 'node:crypto';

export type ResultKind = 'created' | 'updated' | 'replayed';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    title?: string;
    description?: string;
    priority?: number;
    tags?: string[];
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  updatedAt: string;
}

export interface DraftRecord {
  draftId: string;
  version: number;
  title: string;
  description: string;
  priority: number;
  tags: string[];
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRepo {
  get(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRepo {
  get(idempotencyKey: string): ReviseDraftResponse | undefined;
  save(idempotencyKey: string, response: ReviseDraftResponse): void;
}

export interface HandlerDeps {
  drafts: DraftRepo;
  receipts: ReceiptRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createInMemoryDraftRepo(seed: DraftRecord[] = []): DraftRepo {
  const store = new Map<string, DraftRecord>();
  for (const record of seed) {
    store.set(record.draftId, { ...record, tags: [...record.tags] });
  }
  return {
    get(draftId: string): DraftRecord | undefined {
      const found = store.get(draftId);
      return found === undefined ? undefined : { ...found, tags: [...found.tags] };
    },
    save(record: DraftRecord): void {
      store.set(record.draftId, { ...record, tags: [...record.tags] });
    },
  };
}

export function createInMemoryReceiptRepo(): ReceiptRepo {
  const store = new Map<string, ReviseDraftResponse>();
  return {
    get(idempotencyKey: string): ReviseDraftResponse | undefined {
      const found = store.get(idempotencyKey);
      return found === undefined ? undefined : { ...found };
    },
    save(idempotencyKey: string, response: ReviseDraftResponse): void {
      store.set(idempotencyKey, { ...response });
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validatePatch(patch: unknown): HandlerResult<ReviseDraftRequest['patch']> {
  if (!isPlainObject(patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }
  const allowed = new Set(['title', 'description', 'priority', 'tags']);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `patch contains unknown field: ${key}` },
      };
    }
  }
  const result: ReviseDraftRequest['patch'] = {};
  if (patch.title !== undefined) {
    if (!isNonEmptyString(patch.title) || patch.title.length > 200) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'patch.title must be a non-empty string <= 200 chars' },
      };
    }
    result.title = patch.title;
  }
  if (patch.description !== undefined) {
    if (typeof patch.description !== 'string' || patch.description.length > 5000) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'patch.description must be a string <= 5000 chars' },
      };
    }
    result.description = patch.description;
  }
  if (patch.priority !== undefined) {
    if (
      typeof patch.priority !== 'number' ||
      !Number.isInteger(patch.priority) ||
      patch.priority < 0 ||
      patch.priority > 9
    ) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'patch.priority must be an integer in [0, 9]' },
      };
    }
    result.priority = patch.priority;
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags) || patch.tags.length > 32) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'patch.tags must be an array with <= 32 items' },
      };
    }
    const tags: string[] = [];
    for (const tag of patch.tags) {
      if (!isNonEmptyString(tag) || tag.length > 64) {
        return {
          ok: false,
          error: { code: 'INVALID_ARGUMENT', message: 'patch.tags items must be non-empty strings <= 64 chars' },
        };
      }
      tags.push(tag);
    }
    result.tags = tags;
  }
  if (Object.keys(result).length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' } };
  }
  return { ok: true, value: result };
}

export function validateRequest(input: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  if (!isNonEmptyString(input.draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (
    typeof input.expectedVersion !== 'number' ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 1
  ) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' },
    };
  }
  const patchResult = validatePatch(input.patch);
  if (!patchResult.ok) {
    return patchResult;
  }
  return {
    ok: true,
    value: {
      draftId: input.draftId,
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      patch: patchResult.value,
    },
  };
}

export function reviseDraft(
  req: ReviseDraftRequest,
  deps: HandlerDeps,
): HandlerResult<ReviseDraftResponse> {
  const existingReceipt = deps.receipts.get(req.idempotencyKey);
  if (existingReceipt !== undefined) {
    if (existingReceipt.draftId !== req.draftId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different draft',
        },
      };
    }
    return { ok: true, value: { ...existingReceipt, resultKind: 'replayed' } };
  }

  const draft = deps.drafts.get(req.draftId);
  if (draft === undefined) {
    return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: `draft not found: ${req.draftId}` } };
  }
  if (draft.version !== req.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: `expected version ${req.expectedVersion} but current is ${draft.version}`,
      },
    };
  }

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const updatedAt = now().toISOString();

  const next: DraftRecord = {
    draftId: draft.draftId,
    version: draft.version + 1,
    title: req.patch.title ?? draft.title,
    description: req.patch.description ?? draft.description,
    priority: req.patch.priority ?? draft.priority,
    tags: req.patch.tags !== undefined ? [...req.patch.tags] : [...draft.tags],
    updatedAt,
  };
  deps.drafts.save(next);

  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'updated',
    draftId: next.draftId,
    version: next.version,
    updatedAt,
  };
  deps.receipts.save(req.idempotencyKey, response);
  return { ok: true, value: response };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return function handler(input: unknown): HandlerResult<ReviseDraftResponse> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    return reviseDraft(validated.value, deps);
  };
}

export const handler = createReviseDraftHandler({
  drafts: createInMemoryDraftRepo(),
  receipts: createInMemoryReceiptRepo(),
});
