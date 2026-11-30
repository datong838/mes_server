import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    partitionName?: string;
    capacity?: number;
    unit?: string;
    remark?: string;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  draft: PartitionCapacityDraft;
}

export interface PartitionCapacityDraft {
  draftId: string;
  partitionName: string;
  capacity: number;
  unit: string;
  remark: string;
  version: number;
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
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRepo {
  get(draftId: string): PartitionCapacityDraft | undefined;
  save(draft: PartitionCapacityDraft): void;
}

export interface IdempotencyRepo {
  get(key: string): ReviseDraftResponse | undefined;
  put(key: string, response: ReviseDraftResponse): void;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createInMemoryDraftRepo(
  seed: PartitionCapacityDraft[] = [],
): DraftRepo {
  const store = new Map<string, PartitionCapacityDraft>();
  for (const draft of seed) {
    store.set(draft.draftId, { ...draft });
  }
  return {
    get(draftId: string): PartitionCapacityDraft | undefined {
      const found = store.get(draftId);
      return found ? { ...found } : undefined;
    },
    save(draft: PartitionCapacityDraft): void {
      store.set(draft.draftId, { ...draft });
    },
  };
}

export function createInMemoryIdempotencyRepo(): IdempotencyRepo {
  const store = new Map<string, ReviseDraftResponse>();
  return {
    get(key: string): ReviseDraftResponse | undefined {
      const found = store.get(key);
      return found ? { ...found } : undefined;
    },
    put(key: string, response: ReviseDraftResponse): void {
      store.set(key, { ...response });
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' },
    };
  }
  if (!isNonEmptyString(input.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' },
    };
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  if (
    typeof input.expectedVersion !== 'number' ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 1
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'expectedVersion must be a positive integer',
      },
    };
  }
  if (!isPlainObject(input.patch)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' },
    };
  }
  const patch = input.patch;
  if (patch.partitionName !== undefined && !isNonEmptyString(patch.partitionName)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'patch.partitionName must be a non-empty string',
      },
    };
  }
  if (
    patch.capacity !== undefined &&
    (typeof patch.capacity !== 'number' ||
      !Number.isFinite(patch.capacity) ||
      patch.capacity <= 0)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'patch.capacity must be a positive number',
      },
    };
  }
  if (patch.unit !== undefined && !isNonEmptyString(patch.unit)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'patch.unit must be a non-empty string',
      },
    };
  }
  if (patch.remark !== undefined && typeof patch.remark !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'patch.remark must be a string',
      },
    };
  }
  return {
    ok: true,
    value: {
      draftId: input.draftId,
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      patch: {
        partitionName: patch.partitionName,
        capacity: patch.capacity,
        unit: patch.unit,
        remark: patch.remark,
      },
    },
  };
}

function applyPatch(
  draft: PartitionCapacityDraft,
  patch: ReviseDraftRequest['patch'],
): PartitionCapacityDraft {
  return {
    draftId: draft.draftId,
    partitionName: patch.partitionName ?? draft.partitionName,
    capacity: patch.capacity ?? draft.capacity,
    unit: patch.unit ?? draft.unit,
    remark: patch.remark ?? draft.remark,
    version: draft.version,
    updatedAt: draft.updatedAt,
  };
}

function isSameDraft(
  a: PartitionCapacityDraft,
  b: PartitionCapacityDraft,
): boolean {
  return (
    a.draftId === b.draftId &&
    a.partitionName === b.partitionName &&
    a.capacity === b.capacity &&
    a.unit === b.unit &&
    a.remark === b.remark
  );
}

export function createReviseDraftHandler(
  deps: HandlerDeps,
): (req: unknown) => HandlerResult<ReviseDraftResponse> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return function handler(req: unknown): HandlerResult<ReviseDraftResponse> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    const request = validated.value;

    const cached = deps.idempotencyRepo.get(request.idempotencyKey);
    if (cached) {
      if (cached.draftId !== request.draftId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for another draft',
            details: { idempotencyKey: request.idempotencyKey },
          },
        };
      }
      return { ok: true, value: cached };
    }

    const existing = deps.draftRepo.get(request.draftId);
    if (!existing) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: 'draft not found',
          details: { draftId: request.draftId },
        },
      };
    }

    if (existing.version !== request.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'expectedVersion does not match current draft version',
          details: {
            expectedVersion: request.expectedVersion,
            currentVersion: existing.version,
          },
        },
      };
    }

    const patched = applyPatch(existing, request.patch);
    const unchanged = isSameDraft(existing, patched);

    const nextDraft: PartitionCapacityDraft = unchanged
      ? existing
      : {
          ...patched,
          version: existing.version + 1,
          updatedAt: now().toISOString(),
        };

    if (!unchanged) {
      deps.draftRepo.save(nextDraft);
    }

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: request.idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      draftId: nextDraft.draftId,
      version: nextDraft.version,
      draft: { ...nextDraft },
    };

    deps.idempotencyRepo.put(request.idempotencyKey, response);
    return { ok: true, value: response };
  };
}

export const handler = createReviseDraftHandler({
  draftRepo: createInMemoryDraftRepo(),
  idempotencyRepo: createInMemoryIdempotencyRepo(),
});

export default handler;
