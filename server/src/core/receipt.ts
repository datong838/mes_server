import { createHash, randomUUID } from 'node:crypto';
import type { JsonValue } from './validate.js';

export type ReceiptStatus = 'accepted' | 'completed' | 'failed';

export interface ReceiptFailure {
  code: string;
  message: string;
  details?: JsonValue;
}

export interface Receipt {
  receiptId: string;
  apiId: string;
  idempotencyKey: string;
  requestHash: string;
  status: ReceiptStatus;
  createdAt: string;
  updatedAt: string;
  result?: JsonValue;
  error?: ReceiptFailure;
}

export interface CreateReceiptInput {
  apiId: string;
  idempotencyKey: string;
  requestHash: string;
  status?: ReceiptStatus;
  result?: JsonValue;
  error?: ReceiptFailure;
  receiptId?: string;
  now?: Date | string;
}

export interface ReceiptExpectation {
  apiId?: string;
  idempotencyKey?: string;
  requestHash?: string;
}

export class ReceiptException extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ReceiptException';
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function toIso(now?: Date | string): string {
  if (now === undefined) return new Date().toISOString();
  const date = typeof now === 'string' ? new Date(now) : now;
  if (Number.isNaN(date.getTime())) {
    throw new ReceiptException('RECEIPT_INVALID_TIME', 'now must be a valid date');
  }
  return date.toISOString();
}

function assertNonEmpty(value: string, field: string): void {
  if (value.length === 0) {
    throw new ReceiptException('RECEIPT_INVALID_INPUT', `${field} must be non-empty`);
  }
}

export function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function hashPayload(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function createReceipt(input: CreateReceiptInput): Receipt {
  assertNonEmpty(input.apiId, 'apiId');
  assertNonEmpty(input.idempotencyKey, 'idempotencyKey');
  assertNonEmpty(input.requestHash, 'requestHash');
  const createdAt = toIso(input.now);
  const receipt: Receipt = {
    receiptId: input.receiptId ?? randomUUID(),
    apiId: input.apiId,
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    status: input.status ?? 'accepted',
    createdAt,
    updatedAt: createdAt,
  };
  if (input.result !== undefined) receipt.result = input.result;
  if (input.error !== undefined) receipt.error = input.error;
  return receipt;
}

export function completeReceipt(receipt: Receipt, result: JsonValue, now?: Date | string): Receipt {
  return {
    receiptId: receipt.receiptId,
    apiId: receipt.apiId,
    idempotencyKey: receipt.idempotencyKey,
    requestHash: receipt.requestHash,
    status: 'completed',
    createdAt: receipt.createdAt,
    updatedAt: toIso(now),
    result,
  };
}

export function failReceipt(receipt: Receipt, error: ReceiptFailure, now?: Date | string): Receipt {
  return {
    receiptId: receipt.receiptId,
    apiId: receipt.apiId,
    idempotencyKey: receipt.idempotencyKey,
    requestHash: receipt.requestHash,
    status: 'failed',
    createdAt: receipt.createdAt,
    updatedAt: toIso(now),
    error,
  };
}

function isReceiptFailure(value: unknown): value is ReceiptFailure {
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.code) && typeof value.message === 'string';
}

export function isValidReceipt(value: unknown): value is Receipt {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.receiptId)) return false;
  if (!isNonEmptyString(value.apiId)) return false;
  if (!isNonEmptyString(value.idempotencyKey)) return false;
  if (!isNonEmptyString(value.requestHash)) return false;
  if (value.status !== 'accepted' && value.status !== 'completed' && value.status !== 'failed') return false;
  if (!isNonEmptyString(value.createdAt) || !isNonEmptyString(value.updatedAt)) return false;
  if (value.error !== undefined && !isReceiptFailure(value.error)) return false;
  return true;
}

export function verifyReceipt(receipt: unknown, expected: ReceiptExpectation = {}): receipt is Receipt {
  if (!isValidReceipt(receipt)) return false;
  if (expected.apiId !== undefined && receipt.apiId !== expected.apiId) return false;
  if (expected.idempotencyKey !== undefined && receipt.idempotencyKey !== expected.idempotencyKey) return false;
  if (expected.requestHash !== undefined && receipt.requestHash !== expected.requestHash) return false;
  return true;
}
