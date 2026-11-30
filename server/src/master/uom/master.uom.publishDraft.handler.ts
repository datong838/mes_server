/**
 * master.uom.publishDraft handler
 *
 * Publishes a UOM draft (status: draft -> published) with idempotent replay
 * semantics. A publish request carries an idempotency key; if a receipt for
 * that key already exists the original response is replayed (resultKind =
 * 'replayed') instead of mutating state again.
 */

export type ResultKind = 'published' | 'replayed';

export interface PublishDraftRequest {
  /** Idempotency key supplied by the caller. */
  idempotencyKey: string;
  /** Identifier of the draft to publish. */
  draftId: string;
  /** Optional optimistic-concurrency token (draft version). */
  expectedVersion?: number;
  /** Optional operator / actor id for audit. */
  actorId?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  /** Version of the draft after publishing. */
  version: number;
  /** ISO-8601 timestamp of the publish operation. */
  publishedAt: string;
}

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'DRAFT_NOT_FOUND'
  | 'ALREADY_PUBLISHED'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; value: PublishDraftResponse }
  | { ok: false; error: HandlerError };

export interface UomDraftRecord {
  id: string;
  /** Business code of the unit of measure, e.g. "KG". */
  code: string;
  name: string;
  status: 'draft' | 'published' | 'archived';
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface UomRepo {
  findById(id: string): Promise<UomDraftRecord | undefined>;
  save(record: UomDraftRecord): Promise<void>;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  resultKind: ResultKind;
  version: number;
  publishedAt: string;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  uomRepo: UomRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult {
  const error: HandlerError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function toResponse(receipt: ReceiptRecord): PublishDraftResponse {
  return {
    receiptId: receipt.receiptId,
    idempotencyKey: receipt.idempotencyKey,
    resultKind: receipt.resultKind,
    draftId: receipt.draftId,
    version: receipt.version,
    publishedAt: receipt.publishedAt,
  };
}

function validateRequest(req: unknown): HandlerResult | PublishDraftRequest {
  if (req === null || typeof req !== 'object') {
    return fail('VALIDATION_ERROR', 'request body must be an object');
  }
  const raw = req as Record<string, unknown>;

  if (!isNonEmptyString(raw.idempotencyKey)) {
    return fail('VALIDATION_ERROR', 'idempotencyKey is required and must be a non-empty string', {
      field: 'idempotencyKey',
    });
  }
  if (!isNonEmptyString(raw.draftId)) {
    return fail('VALIDATION_ERROR', 'draftId is required and must be a non-empty string', {
      field: 'draftId',
    });
  }

  let expectedVersion: number | undefined;
  if (raw.expectedVersion !== undefined && raw.expectedVersion !== null) {
    if (
      typeof raw.expectedVersion !== 'number' ||
      !Number.isInteger(raw.expectedVersion) ||
      raw.expectedVersion < 0
    ) {
      return fail('VALIDATION_ERROR', 'expectedVersion must be a non-negative integer', {
        field: 'expectedVersion',
      });
    }
    expectedVersion = raw.expectedVersion;
  }

  let actorId: string | undefined;
  if (raw.actorId !== undefined && raw.actorId !== null) {
    if (!isNonEmptyString(raw.actorId)) {
      return fail('VALIDATION_ERROR', 'actorId must be a non-empty string when provided', {
        field: 'actorId',
      });
    }
    actorId = raw.actorId;
  }

  const parsed: PublishDraftRequest = {
    idempotencyKey: raw.idempotencyKey,
    draftId: raw.draftId,
  };
  if (expectedVersion !== undefined) {
    parsed.expectedVersion = expectedVersion;
  }
  if (actorId !== undefined) {
    parsed.actorId = actorId;
  }
  return parsed;
}

export function createPublishDraftHandler(deps: HandlerDeps) {
  return async function publishDraftHandler(req: unknown): Promise<HandlerResult> {
    const parsed = validateRequest(req);
    if ('ok' in parsed) {
      return parsed;
    }
    const request = parsed;

    try {
      // 1) Idempotency replay: a receipt for this key short-circuits the call.
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(request.idempotencyKey);
      if (existingReceipt !== undefined) {
        if (existingReceipt.draftId !== request.draftId) {
          return fail(
            'IDEMPOTENCY_CONFLICT',
            'idempotencyKey was already used for a different draft',
            { idempotencyKey: request.idempotencyKey, existingDraftId: existingReceipt.draftId },
          );
        }
        return { ok: true, value: toResponse({ ...existingReceipt, resultKind: 'replayed' }) };
      }

      // 2) Load the draft.
      const draft = await deps.uomRepo.findById(request.draftId);
      if (draft === undefined) {
        return fail('DRAFT_NOT_FOUND', `draft '${request.draftId}' not found`, {
          draftId: request.draftId,
        });
      }

      // 3) State guard: only drafts may be published.
      if (draft.status === 'published') {
        return fail('ALREADY_PUBLISHED', `draft '${draft.id}' is already published`, {
          draftId: draft.id,
          version: draft.version,
        });
      }
      if (draft.status !== 'draft') {
        return fail('VALIDATION_ERROR', `draft '${draft.id}' cannot be published from status '${draft.status}'`, {
          draftId: draft.id,
          status: draft.status,
        });
      }

      // 4) Optimistic concurrency check.
      if (request.expectedVersion !== undefined && request.expectedVersion !== draft.version) {
        return fail('VERSION_CONFLICT', 'draft version does not match expectedVersion', {
          draftId: draft.id,
          expectedVersion: request.expectedVersion,
          actualVersion: draft.version,
        });
      }

      // 5) Mutate and persist.
      const now = deps.clock.now();
      const publishedAt = now.toISOString();
      const nextVersion = draft.version + 1;
      const updated: UomDraftRecord = {
        ...draft,
        status: 'published',
        version: nextVersion,
        updatedAt: publishedAt,
      };
      await deps.uomRepo.save(updated);

      // 6) Write the receipt so subsequent calls replay.
      const receipt: ReceiptRecord = {
        receiptId: deps.idGenerator.next(),
        idempotencyKey: request.idempotencyKey,
        draftId: updated.id,
        resultKind: 'published',
        version: nextVersion,
        publishedAt,
      };
      await deps.receiptRepo.save(receipt);

      return { ok: true, value: toResponse(receipt) };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error while publishing draft';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(seed: UomDraftRecord[] = []): HandlerDeps {
  const drafts = new Map<string, UomDraftRecord>();
  for (const record of seed) {
    drafts.set(record.id, { ...record });
  }

  const receipts = new Map<string, ReceiptRecord>();
  let idCounter = 0;

  const uomRepo: UomRepo = {
    async findById(id: string): Promise<UomDraftRecord | undefined> {
      const found = drafts.get(id);
      return found === undefined ? undefined : { ...found };
    },
    async save(record: UomDraftRecord): Promise<void> {
      drafts.set(record.id, { ...record });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined> {
      const found = receipts.get(key);
      return found === undefined ? undefined : { ...found };
    },
    async save(record: ReceiptRecord): Promise<void> {
      receipts.set(record.idempotencyKey, { ...record });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator: IdGenerator = {
    next(): string {
      idCounter += 1;
      return `rcpt-${idCounter.toString().padStart(6, '0')}`;
    },
  };

  return { uomRepo, receiptRepo, clock, idGenerator };
}
