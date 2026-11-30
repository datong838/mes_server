import { randomUUID } from 'node:crypto';

export type ReceivePartialRequest = {
  subcontractId: string;
  receiptId: string;
  receivedQty: number;
  receivedAt?: string;
  operatorId: string;
  remark?: string;
};

export type ReceivePartialResponse = {
  subcontractId: string;
  receiptId: string;
  receivedQty: number;
  cumulativeReceivedQty: number;
  remainingQty: number;
  status: 'PARTIAL' | 'COMPLETED';
  receivedAt: string;
};

export type SubcontractRecord = {
  subcontractId: string;
  orderedQty: number;
  receivedQty: number;
  status: 'OPEN' | 'PARTIAL' | 'COMPLETED' | 'CANCELLED';
};

export type ReceiptRecord = {
  receiptId: string;
  subcontractId: string;
  receivedQty: number;
  receivedAt: string;
  operatorId: string;
  remark?: string;
};

export type SubcontractRepo = {
  findSubcontract(subcontractId: string): Promise<SubcontractRecord | null>;
  findReceipt(receiptId: string): Promise<ReceiptRecord | null>;
  applyReceipt(input: {
    subcontractId: string;
    receiptId: string;
    receivedQty: number;
    receivedAt: string;
    operatorId: string;
    remark?: string;
  }): Promise<{ subcontract: SubcontractRecord; receipt: ReceiptRecord }>;
};

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SUBCONTRACT_NOT_FOUND'
  | 'SUBCONTRACT_CANCELLED'
  | 'SUBCONTRACT_COMPLETED'
  | 'RECEIPT_CONFLICT'
  | 'QTY_EXCEEDS_REMAINING';

export class HandlerError extends Error {
  readonly code: HandlerErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: HandlerErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HandlerError';
    this.code = code;
    this.details = details;
  }
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: HandlerErrorCode; message: string; details?: Record<string, unknown> } };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isValidIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) return false;
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function validateRequest(input: unknown): ReceivePartialRequest {
  if (input == null || typeof input !== 'object') {
    throw new HandlerError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.subcontractId)) {
    throw new HandlerError('INVALID_ARGUMENT', 'subcontractId is required');
  }
  if (!isNonEmptyString(raw.receiptId)) {
    throw new HandlerError('INVALID_ARGUMENT', 'receiptId is required');
  }
  if (!isPositiveFiniteNumber(raw.receivedQty)) {
    throw new HandlerError('INVALID_ARGUMENT', 'receivedQty must be a positive number');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    throw new HandlerError('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (raw.receivedAt !== undefined && !isValidIsoDate(raw.receivedAt)) {
    throw new HandlerError('INVALID_ARGUMENT', 'receivedAt must be a valid ISO date string');
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    throw new HandlerError('INVALID_ARGUMENT', 'remark must be a string');
  }

  const req: ReceivePartialRequest = {
    subcontractId: raw.subcontractId,
    receiptId: raw.receiptId,
    receivedQty: raw.receivedQty,
    operatorId: raw.operatorId,
  };
  if (raw.receivedAt !== undefined) {
    req.receivedAt = raw.receivedAt as string;
  }
  if (raw.remark !== undefined) {
    req.remark = raw.remark as string;
  }
  return req;
}

export class SubcontractReceivePartialService {
  private readonly repo: SubcontractRepo;

  constructor(repo: SubcontractRepo) {
    this.repo = repo;
  }

  async receivePartial(input: unknown): Promise<ReceivePartialResponse> {
    const req = validateRequest(input);

    const subcontract = await this.repo.findSubcontract(req.subcontractId);
    if (subcontract == null) {
      throw new HandlerError('SUBCONTRACT_NOT_FOUND', `subcontract ${req.subcontractId} not found`, {
        subcontractId: req.subcontractId,
      });
    }
    if (subcontract.status === 'CANCELLED') {
      throw new HandlerError('SUBCONTRACT_CANCELLED', `subcontract ${req.subcontractId} is cancelled`, {
        subcontractId: req.subcontractId,
      });
    }
    if (subcontract.status === 'COMPLETED') {
      throw new HandlerError('SUBCONTRACT_COMPLETED', `subcontract ${req.subcontractId} is already completed`, {
        subcontractId: req.subcontractId,
      });
    }

    const existingReceipt = await this.repo.findReceipt(req.receiptId);
    if (existingReceipt != null) {
      throw new HandlerError('RECEIPT_CONFLICT', `receipt ${req.receiptId} already exists`, {
        receiptId: req.receiptId,
      });
    }

    const remainingBefore = subcontract.orderedQty - subcontract.receivedQty;
    if (req.receivedQty > remainingBefore) {
      throw new HandlerError(
        'QTY_EXCEEDS_REMAINING',
        `receivedQty ${req.receivedQty} exceeds remaining ${remainingBefore}`,
        { receivedQty: req.receivedQty, remainingQty: remainingBefore },
      );
    }

    const receivedAt = req.receivedAt ?? new Date().toISOString();

    const applied = await this.repo.applyReceipt({
      subcontractId: req.subcontractId,
      receiptId: req.receiptId,
      receivedQty: req.receivedQty,
      receivedAt,
      operatorId: req.operatorId,
      ...(req.remark !== undefined ? { remark: req.remark } : {}),
    });

    const cumulativeReceivedQty = applied.subcontract.receivedQty;
    const remainingQty = applied.subcontract.orderedQty - cumulativeReceivedQty;
    const status: 'PARTIAL' | 'COMPLETED' = remainingQty <= 0 ? 'COMPLETED' : 'PARTIAL';

    return {
      subcontractId: applied.subcontract.subcontractId,
      receiptId: applied.receipt.receiptId,
      receivedQty: applied.receipt.receivedQty,
      cumulativeReceivedQty,
      remainingQty,
      status,
      receivedAt: applied.receipt.receivedAt,
    };
  }
}

export class InMemorySubcontractRepo implements SubcontractRepo {
  private readonly subcontracts = new Map<string, SubcontractRecord>();
  private readonly receipts = new Map<string, ReceiptRecord>();

  constructor(seed?: { subcontracts?: SubcontractRecord[]; receipts?: ReceiptRecord[] }) {
    if (seed?.subcontracts) {
      for (const s of seed.subcontracts) {
        this.subcontracts.set(s.subcontractId, { ...s });
      }
    }
    if (seed?.receipts) {
      for (const r of seed.receipts) {
        this.receipts.set(r.receiptId, { ...r });
      }
    }
  }

  async findSubcontract(subcontractId: string): Promise<SubcontractRecord | null> {
    const found = this.subcontracts.get(subcontractId);
    return found ? { ...found } : null;
  }

  async findReceipt(receiptId: string): Promise<ReceiptRecord | null> {
    const found = this.receipts.get(receiptId);
    return found ? { ...found } : null;
  }

  async applyReceipt(input: {
    subcontractId: string;
    receiptId: string;
    receivedQty: number;
    receivedAt: string;
    operatorId: string;
    remark?: string;
  }): Promise<{ subcontract: SubcontractRecord; receipt: ReceiptRecord }> {
    const current = this.subcontracts.get(input.subcontractId);
    if (current == null) {
      throw new HandlerError('SUBCONTRACT_NOT_FOUND', `subcontract ${input.subcontractId} not found`);
    }
    if (this.receipts.has(input.receiptId)) {
      throw new HandlerError('RECEIPT_CONFLICT', `receipt ${input.receiptId} already exists`);
    }

    const cumulative = current.receivedQty + input.receivedQty;
    const nextStatus: SubcontractRecord['status'] =
      cumulative >= current.orderedQty ? 'COMPLETED' : 'PARTIAL';

    const updatedSubcontract: SubcontractRecord = {
      subcontractId: current.subcontractId,
      orderedQty: current.orderedQty,
      receivedQty: cumulative,
      status: nextStatus,
    };
    this.subcontracts.set(updatedSubcontract.subcontractId, updatedSubcontract);

    const receipt: ReceiptRecord = {
      receiptId: input.receiptId,
      subcontractId: input.subcontractId,
      receivedQty: input.receivedQty,
      receivedAt: input.receivedAt,
      operatorId: input.operatorId,
      ...(input.remark !== undefined ? { remark: input.remark } : {}),
    };
    this.receipts.set(receipt.receiptId, receipt);

    return { subcontract: { ...updatedSubcontract }, receipt: { ...receipt } };
  }
}

export function createReceivePartialHandler(repo: SubcontractRepo) {
  const service = new SubcontractReceivePartialService(repo);
  return async function receivePartialHandler(input: unknown): Promise<HandlerResult<ReceivePartialResponse>> {
    try {
      const data = await service.receivePartial(input);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof HandlerError) {
        return {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        };
      }
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message } };
    }
  };
}

export function newReceiptId(): string {
  return `RCPT-${randomUUID()}`;
}
