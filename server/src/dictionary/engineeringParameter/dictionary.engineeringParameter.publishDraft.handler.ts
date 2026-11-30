import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  draftId: string;
  idempotencyKey: string;
  operatorId?: string;
  comment?: string;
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
  | 'INVALID_INPUT'
  | 'DRAFT_NOT_FOUND'
  | 'ALREADY_PUBLISHED'
  | 'REPO_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; data: PublishDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  status: 'draft' | 'published';
  version: number;
  publishedAt?: string;
}

export interface PublishDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | null>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<PublishDraftResponse | null>;
  markPublished(draftId: string, publishedAt: string): Promise<DraftRecord>;
  saveReceipt(receipt: PublishDraftResponse): Promise<void>;
}

export interface PublishDraftDeps {
  repo: PublishDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): HandlerResult | PublishDraftRequest {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'draftId is required' },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'idempotencyKey is required' },
    };
  }
  if (raw.operatorId !== undefined && typeof raw.operatorId !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'operatorId must be a string' },
    };
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'comment must be a string' },
    };
  }
  const request: PublishDraftRequest = {
    draftId: raw.draftId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.operatorId === 'string') {
    request.operatorId = raw.operatorId;
  }
  if (typeof raw.comment === 'string') {
    request.comment = raw.comment;
  }
  return request;
}

export async function publishDraft(
  input: unknown,
  deps: PublishDraftDeps,
): Promise<HandlerResult> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult;
  }
  const request = validated as PublishDraftRequest;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(
      request.idempotencyKey,
    );
    if (existingReceipt !== null) {
      return {
        ok: true,
        data: { ...existingReceipt, resultKind: 'already_published' },
      };
    }

    const draft = await deps.repo.findDraft(request.draftId);
    if (draft === null) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: `draft ${request.draftId} not found`,
        },
      };
    }

    if (draft.status === 'published') {
      return {
        ok: false,
        error: {
          code: 'ALREADY_PUBLISHED',
          message: `draft ${request.draftId} already published`,
        },
      };
    }

    const publishedAt = now().toISOString();
    const updated = await deps.repo.markPublished(request.draftId, publishedAt);

    const receipt: PublishDraftResponse = {
      receiptId: newId(),
      idempotencyKey: request.idempotencyKey,
      resultKind: 'published',
      draftId: updated.draftId,
      version: updated.version,
      publishedAt: updated.publishedAt ?? publishedAt,
    };

    await deps.repo.saveReceipt(receipt);

    return { ok: true, data: receipt };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown repo error';
    return { ok: false, error: { code: 'REPO_ERROR', message } };
  }
}

export function createInMemoryPublishDraftRepo(
  seed: DraftRecord[] = [],
): PublishDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const record of seed) {
    drafts.set(record.draftId, { ...record });
  }
  const receipts = new Map<string, PublishDraftResponse>();

  return {
    async findDraft(draftId: string): Promise<DraftRecord | null> {
      const found = drafts.get(draftId);
      return found === undefined ? null : { ...found };
    },
    async findReceiptByIdempotencyKey(
      idempotencyKey: string,
    ): Promise<PublishDraftResponse | null> {
      const found = receipts.get(idempotencyKey);
      return found === undefined ? null : { ...found };
    },
    async markPublished(
      draftId: string,
      publishedAt: string,
    ): Promise<DraftRecord> {
      const found = drafts.get(draftId);
      if (found === undefined) {
        throw new Error(`draft ${draftId} not found`);
      }
      const updated: DraftRecord = {
        draftId: found.draftId,
        status: 'published',
        version: found.version + 1,
        publishedAt,
      };
      drafts.set(draftId, updated);
      return { ...updated };
    },
    async saveReceipt(receipt: PublishDraftResponse): Promise<void> {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}

export default publishDraft;
