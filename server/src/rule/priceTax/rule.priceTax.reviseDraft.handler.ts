import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    taxRate?: number;
    priceIncluded?: boolean;
    remark?: string;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  taxRate: number;
  priceIncluded: boolean;
  remark: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  draftId: string;
  version: number;
  taxRate: number;
  priceIncluded: boolean;
  remark: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface Deps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  now?: () => number;
  newId?: () => string;
}

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function fingerprint(req: ReviseDraftRequest): string {
  const patch = req.patch ?? {};
  const parts: string[] = [
    `draftId=${req.draftId}`,
    `expectedVersion=${req.expectedVersion}`,
    `taxRate=${patch.taxRate === undefined ? '' : String(patch.taxRate)}`,
    `priceIncluded=${patch.priceIncluded === undefined ? '' : String(patch.priceIncluded)}`,
    `remark=${patch.remark === undefined ? '' : patch.remark}`,
  ];
  return parts.join('|');
}

function validate(input: unknown): HandlerResult | ReviseDraftRequest {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const req = input as Partial<ReviseDraftRequest>;
  if (typeof req.draftId !== 'string' || req.draftId.trim() === '') {
    return fail('INVALID_ARGUMENT', 'draftId is required');
  }
  if (typeof req.idempotencyKey !== 'string' || req.idempotencyKey.trim() === '') {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (typeof req.expectedVersion !== 'number' || !Number.isInteger(req.expectedVersion) || req.expectedVersion < 0) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer');
  }
  if (req.patch == null || typeof req.patch !== 'object') {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const patch = req.patch as { taxRate?: unknown; priceIncluded?: unknown; remark?: unknown };
  if (patch.taxRate !== undefined) {
    if (typeof patch.taxRate !== 'number' || !Number.isFinite(patch.taxRate) || patch.taxRate < 0 || patch.taxRate > 1) {
      return fail('INVALID_ARGUMENT', 'patch.taxRate must be a number in [0,1]');
    }
  }
  if (patch.priceIncluded !== undefined) {
    if (typeof patch.priceIncluded !== 'boolean') {
      return fail('INVALID_ARGUMENT', 'patch.priceIncluded must be a boolean');
    }
  }
  if (patch.remark !== undefined) {
    if (typeof patch.remark !== 'string' || patch.remark.length > 500) {
      return fail('INVALID_ARGUMENT', 'patch.remark must be a string of at most 500 chars');
    }
  }
  const normalized: ReviseDraftRequest = {
    draftId: req.draftId,
    idempotencyKey: req.idempotencyKey,
    expectedVersion: req.expectedVersion,
    patch: {
      taxRate: patch.taxRate as number | undefined,
      priceIncluded: patch.priceIncluded as boolean | undefined,
      remark: patch.remark as string | undefined,
    },
  };
  return normalized;
}

export function createReviseDraftHandler(deps: Deps) {
  const newId: () => string = deps.newId ?? randomUUID;

  return async function reviseDraft(input: unknown): Promise<HandlerResult> {
    const validated = validate(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    const req = validated as ReviseDraftRequest;

    try {
      const fp = fingerprint(req);
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(req.idempotencyKey);
      if (existingReceipt !== undefined) {
        if (existingReceipt.requestFingerprint !== fp) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with different payload');
        }
        return { ok: true, data: existingReceipt.response };
      }

      const draft = await deps.draftRepo.findById(req.draftId);
      if (draft === undefined) {
        return fail('NOT_FOUND', `draft ${req.draftId} not found`);
      }
      if (draft.version !== req.expectedVersion) {
        return fail('VERSION_CONFLICT', `expected version ${req.expectedVersion} but current is ${draft.version}`);
      }

      const nextTaxRate = req.patch.taxRate !== undefined ? req.patch.taxRate : draft.taxRate;
      const nextPriceIncluded = req.patch.priceIncluded !== undefined ? req.patch.priceIncluded : draft.priceIncluded;
      const nextRemark = req.patch.remark !== undefined ? req.patch.remark : draft.remark;

      const changed =
        nextTaxRate !== draft.taxRate ||
        nextPriceIncluded !== draft.priceIncluded ||
        nextRemark !== draft.remark;

      const resultKind: ResultKind = changed ? 'revised' : 'unchanged';
      const nextVersion = changed ? draft.version + 1 : draft.version;

      if (changed) {
        const updated: DraftRecord = {
          draftId: draft.draftId,
          version: nextVersion,
          taxRate: nextTaxRate,
          priceIncluded: nextPriceIncluded,
          remark: nextRemark,
        };
        await deps.draftRepo.save(updated);
      }

      const response: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey: req.idempotencyKey,
        resultKind,
        draftId: draft.draftId,
        version: nextVersion,
        taxRate: nextTaxRate,
        priceIncluded: nextPriceIncluded,
        remark: nextRemark,
      };

      const receipt: ReceiptRecord = {
        receiptId: response.receiptId,
        idempotencyKey: req.idempotencyKey,
        requestFingerprint: fp,
        response,
      };
      await deps.receiptRepo.save(receipt);

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(seed: DraftRecord[] = []): Deps {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.draftId, { ...d });
  }
  const receipts = new Map<string, ReceiptRecord>();

  const draftRepo: DraftRepo = {
    async findById(draftId: string): Promise<DraftRecord | undefined> {
      const found = drafts.get(draftId);
      return found === undefined ? undefined : { ...found };
    },
    async save(record: DraftRecord): Promise<void> {
      drafts.set(record.draftId, { ...record });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined> {
      const found = receipts.get(key);
      return found === undefined ? undefined : { ...found, response: { ...found.response } };
    },
    async save(record: ReceiptRecord): Promise<void> {
      receipts.set(record.idempotencyKey, { ...record, response: { ...record.response } });
    },
  };

  return { draftRepo, receiptRepo };
}
