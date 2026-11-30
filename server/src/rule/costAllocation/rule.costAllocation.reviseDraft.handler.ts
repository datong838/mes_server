import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised';

export interface CostAllocationLine {
  accountCode: string;
  ratio: number;
}

export interface CostAllocationDraft {
  draftId: string;
  version: number;
  lines: CostAllocationLine[];
  updatedAt: string;
}

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  lines: CostAllocationLine[];
  idempotencyKey?: string;
  operator?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draft: CostAllocationDraft;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; value: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRepo {
  get(draftId: string): Promise<CostAllocationDraft | undefined>;
  save(draft: CostAllocationDraft): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined>;
  save(key: string, response: ReviseDraftResponse): Promise<void>;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  newId?: () => string;
  now?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: HandlerErrorCode, message: string, details?: Record<string, unknown>): HandlerResult {
  const error: HandlerError = details ? { code, message, details } : { code, message };
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateLines(raw: unknown): CostAllocationLine[] | HandlerError {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }
  const lines: CostAllocationLine[] = [];
  let total = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i];
    if (typeof item !== 'object' || item === null) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}] must be an object` };
    }
    const accountCode = (item as { accountCode?: unknown }).accountCode;
    const ratio = (item as { ratio?: unknown }).ratio;
    if (!isNonEmptyString(accountCode)) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].accountCode must be a non-empty string` };
    }
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].ratio must be a number in [0,1]` };
    }
    total += ratio;
    lines.push({ accountCode, ratio });
  }
  if (Math.abs(total - 1) > 1e-6) {
    return { code: 'INVALID_ARGUMENT', message: 'sum of ratio must equal 1', details: { total } };
  }
  return lines;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());

  return async function handler(req: ReviseDraftRequest): Promise<HandlerResult> {
    if (typeof req !== 'object' || req === null) {
      return fail('INVALID_ARGUMENT', 'request body is required');
    }
    if (!isNonEmptyString(req.draftId)) {
      return fail('INVALID_ARGUMENT', 'draftId is required');
    }
    if (typeof req.expectedVersion !== 'number' || !Number.isInteger(req.expectedVersion) || req.expectedVersion < 1) {
      return fail('INVALID_ARGUMENT', 'expectedVersion must be a positive integer');
    }
    const linesOrError = validateLines(req.lines);
    if (isHandlerError(linesOrError)) {
      return { ok: false, error: linesOrError };
    }
    const lines = linesOrError;

    const idempotencyKey = isNonEmptyString(req.idempotencyKey) ? req.idempotencyKey : newId();

    const existing = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return { ok: true, value: existing };
    }

    const draft = await deps.draftRepo.get(req.draftId);
    if (!draft) {
      return fail('DRAFT_NOT_FOUND', `draft ${req.draftId} not found`, { draftId: req.draftId });
    }
    if (draft.version !== req.expectedVersion) {
      return fail('VERSION_CONFLICT', 'draft version mismatch', {
        expectedVersion: req.expectedVersion,
        actualVersion: draft.version,
      });
    }

    const revised: CostAllocationDraft = {
      draftId: draft.draftId,
      version: draft.version + 1,
      lines,
      updatedAt: now(),
    };
    await deps.draftRepo.save(revised);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: 'revised',
      draft: revised,
    };
    await deps.receiptRepo.save(idempotencyKey, response);
    return { ok: true, value: response };
  };
}

export function createInMemoryDeps(seed?: CostAllocationDraft[]): HandlerDeps {
  const drafts = new Map<string, CostAllocationDraft>();
  for (const d of seed ?? []) {
    drafts.set(d.draftId, d);
  }
  const receipts = new Map<string, ReviseDraftResponse>();
  return {
    draftRepo: {
      async get(draftId: string) {
        return drafts.get(draftId);
      },
      async save(draft: CostAllocationDraft) {
        drafts.set(draft.draftId, draft);
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key: string) {
        return receipts.get(key);
      },
      async save(key: string, response: ReviseDraftResponse) {
        receipts.set(key, response);
      },
    },
  };
}

export default createReviseDraftHandler;
