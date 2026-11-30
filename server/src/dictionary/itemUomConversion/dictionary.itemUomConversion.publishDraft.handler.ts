import { randomUUID } from 'node:crypto';

export type PublishDraftStatus = 'PUBLISHED';

export interface PublishDraftRequest {
  draftId: string;
  idempotencyKey?: string;
  operatorId?: string;
  remark?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'PUBLISHED' | 'ALREADY_PUBLISHED';
  draftId: string;
  status: PublishDraftStatus;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_PUBLISHABLE'
  | 'IDEMPOTENCY_CONFLICT';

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
  status: 'DRAFT' | 'PUBLISHED';
  publishedAt?: string;
  version: number;
}

export interface PublishReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  resultKind: 'PUBLISHED' | 'ALREADY_PUBLISHED';
  publishedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | null>;
  markPublished(draftId: string, publishedAt: string): Promise<DraftRecord>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | null>;
  save(record: PublishReceiptRecord): Promise<void>;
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
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const DRAFT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<PublishDraftRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId is required and must be a non-empty string' },
    };
  }
  if (!DRAFT_ID_PATTERN.test(raw.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId has invalid format' },
    };
  }
  if (raw.idempotencyKey !== undefined) {
    if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey has invalid format' },
      };
    }
  }
  if (raw.operatorId !== undefined && !isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string when provided' },
    };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' },
    };
  }
  return {
    ok: true,
    value: {
      draftId: raw.draftId,
      idempotencyKey: raw.idempotencyKey as string | undefined,
      operatorId: raw.operatorId as string | undefined,
      remark: raw.remark as string | undefined,
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export function createPublishDraftHandler(deps: HandlerDeps) {
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  return async function handler(input: unknown): Promise<HandlerResult<PublishDraftResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;
    const idempotencyKey = req.idempotencyKey ?? `draft:${req.draftId}`;

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.draftId !== req.draftId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different draft',
            details: { idempotencyKey, draftId: req.draftId },
          },
        };
      }
      return {
        ok: true,
        value: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: existingReceipt.resultKind,
          draftId: existingReceipt.draftId,
          status: 'PUBLISHED',
          publishedAt: existingReceipt.publishedAt,
        },
      };
    }

    const draft = await deps.draftRepo.findById(req.draftId);
    if (!draft) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: 'draft not found',
          details: { draftId: req.draftId },
        },
      };
    }

    if (draft.status === 'PUBLISHED') {
      const publishedAt = draft.publishedAt ?? clock.now().toISOString();
      const receipt: PublishReceiptRecord = {
        receiptId: idGenerator.next(),
        idempotencyKey,
        draftId: draft.draftId,
        resultKind: 'ALREADY_PUBLISHED',
        publishedAt,
      };
      await deps.receiptRepo.save(receipt);
      return {
        ok: true,
        value: {
          receiptId: receipt.receiptId,
          idempotencyKey: receipt.idempotencyKey,
          resultKind: receipt.resultKind,
          draftId: receipt.draftId,
          status: 'PUBLISHED',
          publishedAt: receipt.publishedAt,
        },
      };
    }

    if (draft.status !== 'DRAFT') {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_PUBLISHABLE',
          message: 'draft is not in a publishable state',
          details: { draftId: draft.draftId, status: draft.status },
        },
      };
    }

    const publishedAt = clock.now().toISOString();
    const updated = await deps.draftRepo.markPublished(draft.draftId, publishedAt);
    const receipt: PublishReceiptRecord = {
      receiptId: idGenerator.next(),
      idempotencyKey,
      draftId: updated.draftId,
      resultKind: 'PUBLISHED',
      publishedAt: updated.publishedAt ?? publishedAt,
    };
    await deps.receiptRepo.save(receipt);
    return {
      ok: true,
      value: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: receipt.resultKind,
        draftId: receipt.draftId,
        status: 'PUBLISHED',
        publishedAt: receipt.publishedAt,
      },
    };
  };
}

export interface InMemoryStore {
  drafts: Map<string, DraftRecord>;
  receipts: Map<string, PublishReceiptRecord>;
}

/** 空的 in-memory 存储（测试用：先建 store，再交给 createInMemoryDeps）。
 *  2026-11-30 补：测试一直 import 这个函数，但实现里只有 createInMemoryDeps，
 *  两者原本成对使用，缺一个就编译不过。 */
export function createInMemoryStore(): InMemoryStore {
  return { drafts: new Map(), receipts: new Map() };
}

export function createInMemoryDeps(store?: InMemoryStore): HandlerDeps & { store: InMemoryStore } {
  const state: InMemoryStore = store ?? createInMemoryStore();
  const draftRepo: DraftRepo = {
    async findById(draftId: string): Promise<DraftRecord | null> {
      const found = state.drafts.get(draftId);
      return found ? { ...found } : null;
    },
    async markPublished(draftId: string, publishedAt: string): Promise<DraftRecord> {
      const found = state.drafts.get(draftId);
      if (!found) {
        throw new Error(`draft ${draftId} disappeared during publish`);
      }
      const updated: DraftRecord = {
        ...found,
        status: 'PUBLISHED',
        publishedAt,
        version: found.version + 1,
      };
      state.drafts.set(draftId, updated);
      return { ...updated };
    },
  };
  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | null> {
      const found = state.receipts.get(idempotencyKey);
      return found ? { ...found } : null;
    },
    async save(record: PublishReceiptRecord): Promise<void> {
      state.receipts.set(record.idempotencyKey, { ...record });
    },
  };
  return { draftRepo, receiptRepo, store: state };
}

export default createPublishDraftHandler;
