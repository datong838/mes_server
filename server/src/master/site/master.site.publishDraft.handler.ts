import { createHash } from 'node:crypto';

export type PublishDraftRequest = {
  siteId: string;
  draftId: string;
  idempotencyKey: string;
  version?: number;
  publishNote?: string;
};

export type PublishDraftResponse = {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'published' | 'replayed';
  siteId: string;
  draftId: string;
  version: number;
  publishedAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT';

export type HandlerResult =
  | { ok: true; status: 200; body: PublishDraftResponse }
  | { ok: false; status: 400 | 404 | 409; error: { code: ErrorCode; message: string } };

export type DraftRecord = {
  siteId: string;
  draftId: string;
  version: number;
  published: boolean;
  publishedAt?: string;
};

export type PublishReceipt = {
  receiptId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  response: PublishDraftResponse;
};

export interface DraftRepo {
  findDraft(siteId: string, draftId: string): Promise<DraftRecord | undefined>;
  markPublished(siteId: string, draftId: string, version: number, publishedAt: string): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<PublishReceipt | undefined>;
  save(receipt: PublishReceipt): Promise<void>;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();

  constructor(seed: DraftRecord[] = []) {
    for (const d of seed) {
      this.drafts.set(`${d.siteId}::${d.draftId}`, { ...d });
    }
  }

  async findDraft(siteId: string, draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(`${siteId}::${draftId}`);
    return found ? { ...found } : undefined;
  }

  async markPublished(siteId: string, draftId: string, version: number, publishedAt: string): Promise<void> {
    const key = `${siteId}::${draftId}`;
    const found = this.drafts.get(key);
    if (!found) return;
    this.drafts.set(key, { ...found, version, published: true, publishedAt });
  }
}

export class InMemoryReceiptRepo implements ReceiptRepo {
  private readonly receipts = new Map<string, PublishReceipt>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<PublishReceipt | undefined> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found, response: { ...found.response } } : undefined;
  }

  async save(receipt: PublishReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt, response: { ...receipt.response } });
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fingerprint(req: PublishDraftRequest): string {
  const canonical = JSON.stringify({
    siteId: req.siteId,
    draftId: req.draftId,
    version: req.version ?? null,
    publishNote: req.publishNote ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function makeReceiptId(idempotencyKey: string, fp: string): string {
  return `rcpt_${createHash('sha256').update(`${idempotencyKey}:${fp}`).digest('hex').slice(0, 24)}`;
}

export type PublishDraftDeps = {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
};

export function createPublishDraftHandler(deps: PublishDraftDeps) {
  const now = deps.now ?? (() => new Date());

  return async function handler(rawReq: unknown): Promise<HandlerResult> {
    if (typeof rawReq !== 'object' || rawReq === null) {
      return {
        ok: false,
        status: 400,
        error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
      };
    }
    const req = rawReq as Partial<PublishDraftRequest>;

    if (!isNonEmptyString(req.siteId)) {
      return { ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', message: 'siteId is required' } };
    }
    if (!isNonEmptyString(req.draftId)) {
      return { ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
    }
    if (!isNonEmptyString(req.idempotencyKey)) {
      return { ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
    }
    if (req.version !== undefined && (!Number.isInteger(req.version) || req.version < 1)) {
      return { ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', message: 'version must be a positive integer' } };
    }
    if (req.publishNote !== undefined && typeof req.publishNote !== 'string') {
      return { ok: false, status: 400, error: { code: 'INVALID_ARGUMENT', message: 'publishNote must be a string' } };
    }

    const normalized: PublishDraftRequest = {
      siteId: req.siteId.trim(),
      draftId: req.draftId.trim(),
      idempotencyKey: req.idempotencyKey.trim(),
      ...(req.version !== undefined ? { version: req.version } : {}),
      ...(req.publishNote !== undefined ? { publishNote: req.publishNote } : {}),
    };

    const fp = fingerprint(normalized);

    const existing = await deps.receiptRepo.findByIdempotencyKey(normalized.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== fp) {
        return {
          ok: false,
          status: 409,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used with different request payload',
          },
        };
      }
      return {
        ok: true,
        status: 200,
        body: { ...existing.response, resultKind: 'replayed' },
      };
    }

    const draft = await deps.draftRepo.findDraft(normalized.siteId, normalized.draftId);
    if (!draft) {
      return {
        ok: false,
        status: 404,
        error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found for given siteId/draftId' },
      };
    }

    if (normalized.version !== undefined && normalized.version !== draft.version) {
      return {
        ok: false,
        status: 409,
        error: {
          code: 'VERSION_CONFLICT',
          message: `version mismatch: expected ${draft.version}, got ${normalized.version}`,
        },
      };
    }

    const publishedAt = now().toISOString();
    const nextVersion = draft.version + 1;
    await deps.draftRepo.markPublished(normalized.siteId, normalized.draftId, nextVersion, publishedAt);

    const response: PublishDraftResponse = {
      receiptId: makeReceiptId(normalized.idempotencyKey, fp),
      idempotencyKey: normalized.idempotencyKey,
      resultKind: 'published',
      siteId: normalized.siteId,
      draftId: normalized.draftId,
      version: nextVersion,
      publishedAt,
    };

    await deps.receiptRepo.save({
      receiptId: response.receiptId,
      idempotencyKey: normalized.idempotencyKey,
      requestFingerprint: fp,
      response,
    });

    return { ok: true, status: 200, body: response };
  };
}

export const defaultPublishDraftHandler = createPublishDraftHandler({
  draftRepo: new InMemoryDraftRepo(),
  receiptRepo: new InMemoryReceiptRepo(),
});

export async function handler(req: unknown): Promise<HandlerResult> {
  return defaultPublishDraftHandler(req);
}
