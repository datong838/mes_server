import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  draftId: string;
  idempotencyKey: string;
  version?: number;
  operatorId?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_PUBLISHABLE'
  | 'VERSION_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  status: 'draft' | 'published';
  version: number;
  publishedVersion: number | null;
  publishedAt: string | null;
}

export interface PublishReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  version: number;
  publishedAt: string;
}

export interface ProductSpecRepo {
  findDraft(draftId: string): Promise<DraftRecord | null>;
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | null>;
  markPublished(draftId: string, version: number, publishedAt: string): Promise<void>;
  saveReceipt(receipt: PublishReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: ProductSpecRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const DRAFT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function validatePublishDraftRequest(input: unknown): HandlerResult<PublishDraftRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  const draftId = raw['draftId'];
  if (typeof draftId !== 'string' || !DRAFT_ID_PATTERN.test(draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId is required and must match [A-Za-z0-9._:-]{1,128}' },
    };
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required and must match [A-Za-z0-9._:-]{8,128}',
      },
    };
  }

  const versionRaw = raw['version'];
  let version: number | undefined;
  if (versionRaw !== undefined) {
    if (typeof versionRaw !== 'number' || !Number.isInteger(versionRaw) || versionRaw < 1) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'version must be a positive integer when provided' },
      };
    }
    version = versionRaw;
  }

  const operatorRaw = raw['operatorId'];
  let operatorId: string | undefined;
  if (operatorRaw !== undefined) {
    if (typeof operatorRaw !== 'string' || operatorRaw.length === 0 || operatorRaw.length > 128) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string up to 128 chars' },
      };
    }
    operatorId = operatorRaw;
  }

  const normalized: PublishDraftRequest = { draftId, idempotencyKey };
  if (version !== undefined) normalized.version = version;
  if (operatorId !== undefined) normalized.operatorId = operatorId;
  return { ok: true, value: normalized };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export async function publishDraftService(
  req: PublishDraftRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<PublishDraftResponse>> {
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(req.idempotencyKey);
  if (existingReceipt) {
    if (existingReceipt.draftId !== req.draftId) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey already used for a different draft',
          details: { idempotencyKey: req.idempotencyKey, draftId: existingReceipt.draftId },
        },
      };
    }
    return {
      ok: true,
      value: {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'already_published',
        draftId: existingReceipt.draftId,
        version: existingReceipt.version,
        publishedAt: existingReceipt.publishedAt,
      },
    };
  }

  const draft = await deps.repo.findDraft(req.draftId);
  if (!draft) {
    return {
      ok: false,
      error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found', details: { draftId: req.draftId } },
    };
  }

  if (draft.status === 'published') {
    return {
      ok: false,
      error: {
        code: 'DRAFT_NOT_PUBLISHABLE',
        message: 'draft already published without matching idempotencyKey',
        details: { draftId: draft.draftId, publishedVersion: draft.publishedVersion },
      },
    };
  }

  if (req.version !== undefined && req.version !== draft.version) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'draft version does not match requested version',
        details: { expected: draft.version, actual: req.version },
      },
    };
  }

  const publishedAt = clock.now().toISOString();
  const receipt: PublishReceiptRecord = {
    receiptId: idGenerator.next(),
    idempotencyKey: req.idempotencyKey,
    draftId: draft.draftId,
    version: draft.version,
    publishedAt,
  };

  await deps.repo.markPublished(draft.draftId, draft.version, publishedAt);
  await deps.repo.saveReceipt(receipt);

  return {
    ok: true,
    value: {
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'published',
      draftId: receipt.draftId,
      version: receipt.version,
      publishedAt: receipt.publishedAt,
    },
  };
}

export function createPublishDraftHandler(deps: HandlerDeps) {
  return async function handler(input: unknown): Promise<HandlerResult<PublishDraftResponse>> {
    const validated = validatePublishDraftRequest(input);
    if (!validated.ok) return validated;
    return publishDraftService(validated.value, deps);
  };
}

export interface InMemorySeed {
  drafts?: DraftRecord[];
  receipts?: PublishReceiptRecord[];
}

export function createInMemoryRepo(seed: InMemorySeed = {}): ProductSpecRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed.drafts ?? []) drafts.set(d.draftId, { ...d });
  const receipts = new Map<string, PublishReceiptRecord>();
  for (const r of seed.receipts ?? []) receipts.set(r.idempotencyKey, { ...r });

  return {
    async findDraft(draftId: string): Promise<DraftRecord | null> {
      const found = drafts.get(draftId);
      return found ? { ...found } : null;
    },
    async findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | null> {
      const found = receipts.get(idempotencyKey);
      return found ? { ...found } : null;
    },
    async markPublished(draftId: string, version: number, publishedAt: string): Promise<void> {
      const found = drafts.get(draftId);
      if (!found) throw new Error(`draft ${draftId} disappeared during publish`);
      found.status = 'published';
      found.publishedVersion = version;
      found.publishedAt = publishedAt;
    },
    async saveReceipt(receipt: PublishReceiptRecord): Promise<void> {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}
