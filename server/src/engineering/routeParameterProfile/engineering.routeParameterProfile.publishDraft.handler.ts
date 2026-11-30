import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'replayed';

export interface PublishDraftRequest {
  profileId: string;
  draftVersion: number;
  idempotencyKey: string;
  operatorId: string;
  comment?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  profileId: string;
  publishedVersion: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: PublishDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  profileId: string;
  draftVersion: number;
  status: 'draft' | 'published';
  publishedVersion: number;
}

export interface PublishReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  profileId: string;
  draftVersion: number;
  publishedVersion: number;
  publishedAt: string;
}

export interface RouteParameterProfileRepo {
  findDraft(profileId: string): Promise<DraftRecord | undefined>;
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | undefined>;
  publishDraft(record: DraftRecord, publishedAt: string): Promise<DraftRecord>;
  saveReceipt(receipt: PublishReceiptRecord): Promise<void>;
}

export class InMemoryRouteParameterProfileRepo implements RouteParameterProfileRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, PublishReceiptRecord>();

  constructor(seed: DraftRecord[] = []) {
    for (const draft of seed) {
      this.drafts.set(draft.profileId, { ...draft });
    }
  }

  async findDraft(profileId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(profileId);
    return found ? { ...found } : undefined;
  }

  async findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<PublishReceiptRecord | undefined> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : undefined;
  }

  async publishDraft(record: DraftRecord, publishedAt: string): Promise<DraftRecord> {
    void publishedAt;
    const next: DraftRecord = {
      ...record,
      status: 'published',
      publishedVersion: record.draftVersion,
    };
    this.drafts.set(next.profileId, next);
    return { ...next };
  }

  async saveReceipt(receipt: PublishReceiptRecord): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function validatePublishDraftRequest(input: unknown):
  | { ok: true; value: PublishDraftRequest }
  | { ok: false; error: HandlerError } {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  if (!isNonEmptyString(raw.profileId)) missing.push('profileId');
  if (!isPositiveInteger(raw.draftVersion)) missing.push('draftVersion');
  if (!isNonEmptyString(raw.idempotencyKey)) missing.push('idempotencyKey');
  if (!isNonEmptyString(raw.operatorId)) missing.push('operatorId');
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `invalid or missing fields: ${missing.join(', ')}`,
        details: { fields: missing },
      },
    };
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string when provided' },
    };
  }
  return {
    ok: true,
    value: {
      profileId: (raw.profileId as string).trim(),
      draftVersion: raw.draftVersion as number,
      idempotencyKey: (raw.idempotencyKey as string).trim(),
      operatorId: (raw.operatorId as string).trim(),
      comment: raw.comment as string | undefined,
    },
  };
}

export interface PublishDraftDeps {
  repo: RouteParameterProfileRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

export async function publishDraftService(
  req: PublishDraftRequest,
  deps: PublishDraftDeps,
): Promise<HandlerResult> {
  const now = deps.now ?? (() => new Date());
  const newReceiptId = deps.newReceiptId ?? (() => randomUUID());

  const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(req.idempotencyKey);
  if (existingReceipt) {
    return {
      ok: true,
      data: {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'replayed',
        profileId: existingReceipt.profileId,
        publishedVersion: existingReceipt.publishedVersion,
        publishedAt: existingReceipt.publishedAt,
      },
    };
  }

  const draft = await deps.repo.findDraft(req.profileId);
  if (!draft) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `route parameter profile draft not found: ${req.profileId}`,
        details: { profileId: req.profileId },
      },
    };
  }

  if (draft.draftVersion !== req.draftVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: `draft version mismatch: expected ${draft.draftVersion}, got ${req.draftVersion}`,
        details: { expected: draft.draftVersion, actual: req.draftVersion },
      },
    };
  }

  const publishedAt = now().toISOString();
  const published = await deps.repo.publishDraft(draft, publishedAt);
  const receipt: PublishReceiptRecord = {
    receiptId: newReceiptId(),
    idempotencyKey: req.idempotencyKey,
    profileId: published.profileId,
    draftVersion: req.draftVersion,
    publishedVersion: published.publishedVersion,
    publishedAt,
  };
  await deps.repo.saveReceipt(receipt);

  return {
    ok: true,
    data: {
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'published',
      profileId: receipt.profileId,
      publishedVersion: receipt.publishedVersion,
      publishedAt: receipt.publishedAt,
    },
  };
}

export function createPublishDraftHandler(deps: PublishDraftDeps) {
  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validatePublishDraftRequest(req);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await publishDraftService(validated.value, deps);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: `publish draft failed: ${message}` },
      };
    }
  };
}

export const defaultRepo = new InMemoryRouteParameterProfileRepo();

export const handler = createPublishDraftHandler({ repo: defaultRepo });
