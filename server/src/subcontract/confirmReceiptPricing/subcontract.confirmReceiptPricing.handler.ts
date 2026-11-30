import { randomUUID } from 'node:crypto';

export type SubcontractReceiptPricingStatus = 'PENDING' | 'CONFIRMED' | 'REJECTED';

export interface SubcontractReceiptPricingLine {
  lineId: string;
  materialCode: string;
  receivedQty: number;
  unitPrice: number;
  amount: number;
}

export interface SubcontractReceiptPricingRecord {
  id: string;
  tenantId: string;
  receiptId: string;
  subcontractOrderId: string;
  currency: string;
  totalAmount: number;
  status: SubcontractReceiptPricingStatus;
  lines: SubcontractReceiptPricingLine[];
  remark: string | null;
  confirmedBy: string | null;
  confirmedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConfirmReceiptPricingInput {
  tenantId: string;
  receiptId: string;
  subcontractOrderId: string;
  currency: string;
  lines: Array<{
    lineId: string;
    materialCode: string;
    receivedQty: number;
    unitPrice: number;
  }>;
  remark?: string | null;
  operatorId: string;
  idempotencyKey: string;
}

export interface ConfirmReceiptPricingResult {
  record: SubcontractReceiptPricingRecord;
  idempotentReplay: boolean;
}

export type SubcontractErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class SubcontractError extends Error {
  readonly code: SubcontractErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: SubcontractErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SubcontractError';
    this.code = code;
    this.details = details;
  }
}

export interface ReceiptPricingRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<SubcontractReceiptPricingRecord | null>;
  findReceipt(tenantId: string, receiptId: string): Promise<{ receiptId: string; subcontractOrderId: string; status: string } | null>;
  insert(record: SubcontractReceiptPricingRecord, idempotencyKey: string): Promise<void>;
}

export interface HandlerDeps {
  repo: ReceiptPricingRepo;
  newId?: () => string;
  now?: () => Date;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function assertInput(input: ConfirmReceiptPricingInput): void {
  if (input == null || typeof input !== 'object') {
    throw new SubcontractError('INVALID_ARGUMENT', 'request body is required');
  }
  if (!isNonEmptyString(input.tenantId)) {
    throw new SubcontractError('INVALID_ARGUMENT', 'tenantId is required');
  }
  if (!isNonEmptyString(input.receiptId)) {
    throw new SubcontractError('INVALID_ARGUMENT', 'receiptId is required');
  }
  if (!isNonEmptyString(input.subcontractOrderId)) {
    throw new SubcontractError('INVALID_ARGUMENT', 'subcontractOrderId is required');
  }
  if (!isNonEmptyString(input.currency)) {
    throw new SubcontractError('INVALID_ARGUMENT', 'currency is required');
  }
  if (!isNonEmptyString(input.operatorId)) {
    throw new SubcontractError('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    throw new SubcontractError('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new SubcontractError('INVALID_ARGUMENT', 'lines must be a non-empty array');
  }
  const seen = new Set<string>();
  for (const line of input.lines) {
    if (line == null || typeof line !== 'object') {
      throw new SubcontractError('INVALID_ARGUMENT', 'line must be an object');
    }
    if (!isNonEmptyString(line.lineId)) {
      throw new SubcontractError('INVALID_ARGUMENT', 'line.lineId is required');
    }
    if (seen.has(line.lineId)) {
      throw new SubcontractError('INVALID_ARGUMENT', `duplicate lineId: ${line.lineId}`);
    }
    seen.add(line.lineId);
    if (!isNonEmptyString(line.materialCode)) {
      throw new SubcontractError('INVALID_ARGUMENT', `line.materialCode is required for ${line.lineId}`);
    }
    if (!isPositiveNumber(line.receivedQty)) {
      throw new SubcontractError('INVALID_ARGUMENT', `line.receivedQty must be positive for ${line.lineId}`);
    }
    if (!isPositiveNumber(line.unitPrice)) {
      throw new SubcontractError('INVALID_ARGUMENT', `line.unitPrice must be positive for ${line.lineId}`);
    }
  }
}

export function createConfirmReceiptPricingHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function confirmReceiptPricing(
    input: ConfirmReceiptPricingInput,
  ): Promise<ConfirmReceiptPricingResult> {
    assertInput(input);

    const existing = await deps.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.receiptId !== input.receiptId) {
        throw new SubcontractError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used for a different receipt',
          { receiptId: existing.receiptId },
        );
      }
      return { record: existing, idempotentReplay: true };
    }

    const receipt = await deps.repo.findReceipt(input.tenantId, input.receiptId);
    if (!receipt) {
      throw new SubcontractError('NOT_FOUND', `receipt not found: ${input.receiptId}`);
    }
    if (receipt.subcontractOrderId !== input.subcontractOrderId) {
      throw new SubcontractError('CONFLICT', 'receipt does not belong to the given subcontract order', {
        expected: receipt.subcontractOrderId,
        actual: input.subcontractOrderId,
      });
    }
    if (receipt.status === 'CANCELLED') {
      throw new SubcontractError('CONFLICT', 'receipt is cancelled and cannot be priced');
    }

    const lines: SubcontractReceiptPricingLine[] = input.lines.map((line) => ({
      lineId: line.lineId,
      materialCode: line.materialCode,
      receivedQty: line.receivedQty,
      unitPrice: line.unitPrice,
      amount: round2(line.receivedQty * line.unitPrice),
    }));
    const totalAmount = round2(lines.reduce((sum, line) => sum + line.amount, 0));
    const timestamp = now().toISOString();

    const record: SubcontractReceiptPricingRecord = {
      id: newId(),
      tenantId: input.tenantId,
      receiptId: input.receiptId,
      subcontractOrderId: input.subcontractOrderId,
      currency: input.currency,
      totalAmount,
      status: 'CONFIRMED',
      lines,
      remark: input.remark ?? null,
      confirmedBy: input.operatorId,
      confirmedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    await deps.repo.insert(record, input.idempotencyKey);
    return { record, idempotentReplay: false };
  };
}

export type ConfirmReceiptPricingHandler = ReturnType<typeof createConfirmReceiptPricingHandler>;

/** 测试里用的名字（ConfirmReceiptPricingRecord）与实现里的
 *  SubcontractReceiptPricingRecord 是同一个实体，别名保留向后兼容。 */
export type ConfirmReceiptPricingRecord = SubcontractReceiptPricingRecord;
