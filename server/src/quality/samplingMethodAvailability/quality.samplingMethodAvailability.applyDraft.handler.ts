import { randomUUID } from 'node:crypto';

export interface ApplyDraftRequest {
  draftId: string;
  idempotencyKey: string;
  operator?: string;
  comment?: string;
}

export interface ApplyDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'applied' | 'replayed';
  draftId: string;
  appliedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_APPLICABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface SuccessResponse {
  ok: true;
  data: ApplyDraftResponse;
}

export type HandlerResponse = SuccessResponse | ErrorResponse;

export interface DraftRecord {
  draftId: string;
  status: 'draft' | 'applied' | 'archived';
  samplingMethodCode: string;
  availability: boolean;
}

export interface ApplyReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  resultKind: 'applied' | 'replayed';
  appliedAt: string;
}

export interface ApplyDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<ApplyReceiptRecord | undefined>;
  markDraftApplied(draftId: string): Promise<void>;
  saveReceipt(record: ApplyReceiptRecord): Promise<void>;
}

export interface ApplyDraftDeps {
  repo: ApplyDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const DRAFT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(req: unknown): { ok: true; value: ApplyDraftRequest } | ErrorResponse {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId) || !DRAFT_ID_PATTERN.test(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required and must match [A-Za-z0-9._:-]{1,128}' };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required and must match [A-Za-z0-9._:-]{8,128}' };
  }
  if (raw.operator !== undefined && typeof raw.operator !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operator must be a string when provided' };
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'comment must be a string when provided' };
  }
  return {
    ok: true,
    value: {
      draftId: raw.draftId,
      idempotencyKey: raw.idempotencyKey,
      operator: raw.operator as string | undefined,
      comment: raw.comment as string | undefined,
    },
  };
}

export function createApplyDraftHandler(deps: ApplyDraftDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<HandlerResponse> {
    const validated = validateRequest(req);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    const input = (validated as { ok: true; value: ApplyDraftRequest }).value;

    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(input.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.draftId !== input.draftId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different draftId',
        };
      }
      return {
        ok: true,
        data: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: 'replayed',
          draftId: existingReceipt.draftId,
          appliedAt: existingReceipt.appliedAt,
        },
      };
    }

    const draft = await deps.repo.findDraft(input.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${input.draftId} not found` };
    }
    if (draft.status !== 'draft') {
      return {
        ok: false,
        code: 'DRAFT_NOT_APPLICABLE',
        message: `draft ${input.draftId} is in status ${draft.status} and cannot be applied`,
      };
    }

    await deps.repo.markDraftApplied(draft.draftId);

    const receipt: ApplyReceiptRecord = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      draftId: draft.draftId,
      resultKind: 'applied',
      appliedAt: now().toISOString(),
    };
    await deps.repo.saveReceipt(receipt);

    return {
      ok: true,
      data: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: 'applied',
        draftId: receipt.draftId,
        appliedAt: receipt.appliedAt,
      },
    };
  };
}

export function createInMemoryApplyDraftRepo(seed?: {
  drafts?: DraftRecord[];
  receipts?: ApplyReceiptRecord[];
}): ApplyDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed?.drafts ?? []) {
    drafts.set(d.draftId, { ...d });
  }
  const receipts = new Map<string, ApplyReceiptRecord>();
  for (const r of seed?.receipts ?? []) {
    receipts.set(r.idempotencyKey, { ...r });
  }
  return {
    async findDraft(draftId: string): Promise<DraftRecord | undefined> {
      const found = drafts.get(draftId);
      return found ? { ...found } : undefined;
    },
    async findReceiptByIdempotencyKey(idempotencyKey: string): Promise<ApplyReceiptRecord | undefined> {
      const found = receipts.get(idempotencyKey);
      return found ? { ...found } : undefined;
    },
    async markDraftApplied(draftId: string): Promise<void> {
      const found = drafts.get(draftId);
      if (!found) {
        throw new Error(`draft ${draftId} disappeared during apply`);
      }
      drafts.set(draftId, { ...found, status: 'applied' });
    },
    async saveReceipt(record: ApplyReceiptRecord): Promise<void> {
      if (receipts.has(record.idempotencyKey)) {
        throw new Error(`receipt for idempotencyKey ${record.idempotencyKey} already exists`);
      }
      receipts.set(record.idempotencyKey, { ...record });
    },
  };
}
