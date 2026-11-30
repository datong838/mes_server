import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedRevision: number;
  patch: {
    profileId?: string;
    adoptionScope?: string;
    notes?: string;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; data: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  revision: number;
  profileId: string;
  adoptionScope: string;
  notes: string;
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): ReviseDraftResponse | undefined;
  save(key: string, response: ReviseDraftResponse): void;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(
  req: ReviseDraftRequest,
): HandlerResult | ReviseDraftRequest {
  if (!isPlainObject(req)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' },
    };
  }
  if (!isNonEmptyString(req.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' },
    };
  }
  if (!isNonEmptyString(req.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  if (
    typeof req.expectedRevision !== 'number' ||
    !Number.isInteger(req.expectedRevision) ||
    req.expectedRevision < 0
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'expectedRevision must be a non-negative integer',
      },
    };
  }
  if (!isPlainObject(req.patch)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' },
    };
  }
  const patch = req.patch;
  if (patch.profileId !== undefined && !isNonEmptyString(patch.profileId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'patch.profileId must be a non-empty string',
      },
    };
  }
  if (
    patch.adoptionScope !== undefined &&
    !isNonEmptyString(patch.adoptionScope)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'patch.adoptionScope must be a non-empty string',
      },
    };
  }
  if (patch.notes !== undefined && typeof patch.notes !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'patch.notes must be a string',
      },
    };
  }
  return req;
}

function isValidationFailure(
  value: HandlerResult | ReviseDraftRequest,
): value is HandlerResult {
  return (value as { ok?: unknown }).ok === false;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function reviseDraft(
    req: ReviseDraftRequest,
  ): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if (isValidationFailure(validated)) {
      return validated;
    }

    const existingReceipt = deps.receiptRepo.findByIdempotencyKey(
      validated.idempotencyKey,
    );
    if (existingReceipt !== undefined) {
      return { ok: true, data: existingReceipt };
    }

    const draft = deps.draftRepo.findById(validated.draftId);
    if (draft === undefined) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: `draft ${validated.draftId} not found`,
        },
      };
    }

    if (draft.revision !== validated.expectedRevision) {
      return {
        ok: false,
        error: {
          code: 'REVISION_CONFLICT',
          message: `expected revision ${validated.expectedRevision} but found ${draft.revision}`,
        },
      };
    }

    const patch = validated.patch;
    const nextProfileId = patch.profileId ?? draft.profileId;
    const nextAdoptionScope = patch.adoptionScope ?? draft.adoptionScope;
    const nextNotes = patch.notes ?? draft.notes;

    const changed =
      nextProfileId !== draft.profileId ||
      nextAdoptionScope !== draft.adoptionScope ||
      nextNotes !== draft.notes;

    const now = deps.clock.now();
    const updatedAt = now.toISOString();
    const nextRevision = changed ? draft.revision + 1 : draft.revision;

    if (changed) {
      const updated: DraftRecord = {
        draftId: draft.draftId,
        revision: nextRevision,
        profileId: nextProfileId,
        adoptionScope: nextAdoptionScope,
        notes: nextNotes,
        updatedAt,
      };
      deps.draftRepo.save(updated);
    }

    const response: ReviseDraftResponse = {
      receiptId: deps.idGenerator.next(),
      idempotencyKey: validated.idempotencyKey,
      resultKind: changed ? 'revised' : 'unchanged',
      draftId: draft.draftId,
      revision: nextRevision,
      updatedAt,
    };

    deps.receiptRepo.save(validated.idempotencyKey, response);

    return { ok: true, data: response };
  };
}

export function createInMemoryDeps(seed: DraftRecord[] = []): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  for (const record of seed) {
    drafts.set(record.draftId, { ...record });
  }
  const receipts = new Map<string, ReviseDraftResponse>();

  const draftRepo: DraftRepo = {
    findById(draftId: string): DraftRecord | undefined {
      const found = drafts.get(draftId);
      return found === undefined ? undefined : { ...found };
    },
    save(record: DraftRecord): void {
      drafts.set(record.draftId, { ...record });
    },
  };

  const receiptRepo: ReceiptRepo = {
    findByIdempotencyKey(key: string): ReviseDraftResponse | undefined {
      const found = receipts.get(key);
      return found === undefined ? undefined : { ...found };
    },
    save(key: string, response: ReviseDraftResponse): void {
      receipts.set(key, { ...response });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator: IdGenerator = {
    next(): string {
      return randomUUID();
    },
  };

  return { draftRepo, receiptRepo, clock, idGenerator };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());
