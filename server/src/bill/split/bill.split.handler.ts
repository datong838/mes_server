import { randomUUID } from 'node:crypto';

export type BillSplitErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BILL_NOT_FOUND'
  | 'BILL_ALREADY_SPLIT'
  | 'SPLIT_AMOUNT_MISMATCH'
  | 'IDEMPOTENCY_CONFLICT';

export interface BillSplitError {
  code: BillSplitErrorCode;
  message: string;
}

export interface BillSplitItem {
  itemId: string;
  amount: number;
  remark?: string;
}

export interface BillSplitRequest {
  billId: string;
  idempotencyKey: string;
  splits: BillSplitItem[];
}

export interface BillSplitResultItem {
  splitId: string;
  itemId: string;
  amount: number;
  remark?: string;
}

export interface BillSplitResponse {
  billId: string;
  parentAmount: number;
  splits: BillSplitResultItem[];
  idempotencyKey: string;
}

export interface BillRecord {
  billId: string;
  amount: number;
  status: 'OPEN' | 'SPLIT' | 'CLOSED';
}

export interface BillSplitRepo {
  findBill(billId: string): Promise<BillRecord | null>;
  findByIdempotencyKey(key: string): Promise<BillSplitResponse | null>;
  saveSplit(
    billId: string,
    idempotencyKey: string,
    splits: BillSplitResultItem[],
  ): Promise<BillSplitResponse>;
}

export interface BillSplitDeps {
  repo: BillSplitRepo;
  newId?: () => string;
}

export type BillSplitOutcome =
  | { ok: true; value: BillSplitResponse }
  | { ok: false; error: BillSplitError };

export function isBillSplitError<T>(v: T | BillSplitError): v is BillSplitError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFinitePositiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function validateRequest(input: unknown): BillSplitError | BillSplitRequest {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.billId)) {
    return { code: 'INVALID_ARGUMENT', message: 'billId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!Array.isArray(raw.splits) || raw.splits.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'splits must be a non-empty array' };
  }
  const splits: BillSplitItem[] = [];
  for (let i = 0; i < raw.splits.length; i += 1) {
    const entry: unknown = raw.splits[i];
    if (entry == null || typeof entry !== 'object') {
      return { code: 'INVALID_ARGUMENT', message: `splits[${i}] must be an object` };
    }
    const item = entry as Record<string, unknown>;
    if (!isNonEmptyString(item.itemId)) {
      return { code: 'INVALID_ARGUMENT', message: `splits[${i}].itemId is required` };
    }
    if (!isFinitePositiveNumber(item.amount)) {
      return { code: 'INVALID_ARGUMENT', message: `splits[${i}].amount must be a positive number` };
    }
    if (item.remark !== undefined && typeof item.remark !== 'string') {
      return { code: 'INVALID_ARGUMENT', message: `splits[${i}].remark must be a string` };
    }
    const parsed: BillSplitItem = {
      itemId: item.itemId,
      amount: round2(item.amount),
    };
    if (typeof item.remark === 'string') {
      parsed.remark = item.remark;
    }
    splits.push(parsed);
  }
  return {
    billId: raw.billId,
    idempotencyKey: raw.idempotencyKey,
    splits,
  };
}

export async function handleBillSplit(
  deps: BillSplitDeps,
  input: unknown,
): Promise<BillSplitOutcome> {
  const validated = validateRequest(input);
  if (isBillSplitError(validated)) {
    return { ok: false, error: validated };
  }
  const req = validated;

  const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
  if (existing != null) {
    if (existing.billId !== req.billId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for another bill',
        },
      };
    }
    return { ok: true, value: existing };
  }

  const bill = await deps.repo.findBill(req.billId);
  if (bill == null) {
    return { ok: false, error: { code: 'BILL_NOT_FOUND', message: 'bill not found' } };
  }
  if (bill.status === 'SPLIT') {
    return {
      ok: false,
      error: { code: 'BILL_ALREADY_SPLIT', message: 'bill has already been split' },
    };
  }
  if (bill.status === 'CLOSED') {
    return {
      ok: false,
      error: { code: 'BILL_ALREADY_SPLIT', message: 'bill is closed and cannot be split' },
    };
  }

  const total = round2(req.splits.reduce((acc, s) => acc + s.amount, 0));
  if (total !== round2(bill.amount)) {
    return {
      ok: false,
      error: {
        code: 'SPLIT_AMOUNT_MISMATCH',
        message: `split total ${total} does not equal bill amount ${bill.amount}`,
      },
    };
  }

  const newId = deps.newId ?? randomUUID;
  const resultItems: BillSplitResultItem[] = req.splits.map((s) => {
    const item: BillSplitResultItem = {
      splitId: newId(),
      itemId: s.itemId,
      amount: s.amount,
    };
    if (s.remark !== undefined) {
      item.remark = s.remark;
    }
    return item;
  });

  const saved = await deps.repo.saveSplit(req.billId, req.idempotencyKey, resultItems);
  return { ok: true, value: saved };
}

export function createInMemoryBillSplitRepo(
  bills: BillRecord[],
): BillSplitRepo {
  const billMap = new Map<string, BillRecord>();
  for (const b of bills) {
    billMap.set(b.billId, { ...b });
  }
  const idemMap = new Map<string, BillSplitResponse>();
  return {
    async findBill(billId: string): Promise<BillRecord | null> {
      const found = billMap.get(billId);
      return found == null ? null : { ...found };
    },
    async findByIdempotencyKey(key: string): Promise<BillSplitResponse | null> {
      const found = idemMap.get(key);
      return found == null ? null : { ...found, splits: found.splits.map((s) => ({ ...s })) };
    },
    async saveSplit(
      billId: string,
      idempotencyKey: string,
      splits: BillSplitResultItem[],
    ): Promise<BillSplitResponse> {
      const bill = billMap.get(billId);
      if (bill == null) {
        throw new Error(`bill ${billId} not found`);
      }
      bill.status = 'SPLIT';
      const resp: BillSplitResponse = {
        billId,
        parentAmount: bill.amount,
        splits: splits.map((s) => ({ ...s })),
        idempotencyKey,
      };
      idemMap.set(idempotencyKey, resp);
      return { ...resp, splits: resp.splits.map((s) => ({ ...s })) };
    },
  };
}
