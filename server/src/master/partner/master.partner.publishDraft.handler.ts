import { randomUUID } from 'node:crypto';

export type PublishDraftStatus = 'published';

export interface PublishDraftRequest {
  partnerId: string;
  draftId: string;
  idempotencyKey: string;
  operatorId?: string;
  publishNote?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'published' | 'already_published';
  partnerId: string;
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
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: PublishDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  draftId: string;
  partnerId: string;
  status: 'draft' | 'published';
  publishedAt?: string;
}

export interface PublishReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  partnerId: string;
  draftId: string;
  resultKind: 'published' | 'already_published';
  publishedAt: string;
}

export interface PartnerPublishDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | undefined>;
  markPublished(draftId: string, publishedAt: string): Promise<void>;
  saveReceipt(record: PublishReceiptRecord): Promise<void>;
}

export class InMemoryPartnerPublishDraftRepo implements PartnerPublishDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, PublishReceiptRecord>();

  constructor(seedDrafts: DraftRecord[] = []) {
    for (const draft of seedDrafts) {
      this.drafts.set(draft.draftId, { ...draft });
    }
  }

  async findDraft(draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : undefined;
  }

  async findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | undefined> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : undefined;
  }

  async markPublished(draftId: string, publishedAt: string): Promise<void> {
    const found = this.drafts.get(draftId);
    if (!found) {
      return;
    }
    this.drafts.set(draftId, { ...found, status: 'published', publishedAt });
  }

  async saveReceipt(record: PublishReceiptRecord): Promise<void> {
    this.receipts.set(record.idempotencyKey, { ...record });
  }
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

function validateRequest(input: unknown): { ok: true; value: PublishDraftRequest } | HandlerError {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.partnerId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'partnerId is required' };
  }
  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.operatorId !== undefined && !isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string when provided' };
  }
  if (raw.publishNote !== undefined && typeof raw.publishNote !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'publishNote must be a string when provided' };
  }
  const value: PublishDraftRequest = {
    partnerId: raw.partnerId.trim(),
    draftId: raw.draftId.trim(),
    idempotencyKey: raw.idempotencyKey.trim(),
  };
  if (isNonEmptyString(raw.operatorId)) {
    value.operatorId = raw.operatorId.trim();
  }
  if (typeof raw.publishNote === 'string') {
    value.publishNote = raw.publishNote;
  }
  return { ok: true, value };
}

export interface PublishDraftDeps {
  repo: PartnerPublishDraftRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

export function createPublishDraftHandler(deps: PublishDraftDeps) {
  const now = deps.now ?? (() => new Date());
  const newReceiptId = deps.newReceiptId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    const input = validated.value;

    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(input.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.partnerId !== input.partnerId || existingReceipt.draftId !== input.draftId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different publish request',
        };
      }
      return {
        ok: true,
        data: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: existingReceipt.resultKind,
          partnerId: existingReceipt.partnerId,
          draftId: existingReceipt.draftId,
          status: 'published',
          publishedAt: existingReceipt.publishedAt,
        },
      };
    }

    const draft = await deps.repo.findDraft(input.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${input.draftId} not found` };
    }
    if (draft.partnerId !== input.partnerId) {
      return {
        ok: false,
        code: 'DRAFT_NOT_PUBLISHABLE',
        message: 'draft does not belong to the given partner',
      };
    }

    const publishedAt = draft.status === 'published' && draft.publishedAt ? draft.publishedAt : now().toISOString();
    const resultKind: 'published' | 'already_published' = draft.status === 'published' ? 'already_published' : 'published';

    if (draft.status !== 'published') {
      await deps.repo.markPublished(draft.draftId, publishedAt);
    }

    const receipt: PublishReceiptRecord = {
      receiptId: newReceiptId(),
      idempotencyKey: input.idempotencyKey,
      partnerId: input.partnerId,
      draftId: input.draftId,
      resultKind,
      publishedAt,
    };
    await deps.repo.saveReceipt(receipt);

    return {
      ok: true,
      data: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: receipt.resultKind,
        partnerId: receipt.partnerId,
        draftId: receipt.draftId,
        status: 'published',
        publishedAt: receipt.publishedAt,
      },
    };
  };
}

export const handler = createPublishDraftHandler({ repo: new InMemoryPartnerPublishDraftRepo() });

export default handler;
