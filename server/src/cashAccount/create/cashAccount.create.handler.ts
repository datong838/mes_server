import { randomUUID } from 'node:crypto';

export interface CashAccountCreateRequest {
  tenantId: string;
  accountCode: string;
  accountName: string;
  currency: string;
  accountType: 'CASH' | 'BANK' | 'VIRTUAL';
  bankName?: string;
  bankAccountNo?: string;
  openingBalance?: number;
  remark?: string;
}

export interface CashAccountRecord {
  id: string;
  tenantId: string;
  accountCode: string;
  accountName: string;
  currency: string;
  accountType: 'CASH' | 'BANK' | 'VIRTUAL';
  bankName: string | null;
  bankAccountNo: string | null;
  openingBalance: number;
  remark: string | null;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
  createdAt: string;
}

export interface CashAccountCreateResponse {
  code: 'OK';
  data: CashAccountRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_ACCOUNT_CODE'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ErrorResponse };

export interface CashAccountRepo {
  findByTenantAndCode(tenantId: string, accountCode: string): Promise<CashAccountRecord | null>;
  insert(record: CashAccountRecord): Promise<CashAccountRecord>;
}

export interface IdGenerator {
  next(): string;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: CashAccountRepo;
  idGenerator?: IdGenerator;
  clock?: Clock;
}

const ACCOUNT_TYPES: ReadonlyArray<CashAccountCreateRequest['accountType']> = [
  'CASH',
  'BANK',
  'VIRTUAL',
];

const CURRENCY_RE = /^[A-Z]{3}$/;
const ACCOUNT_CODE_RE = /^[A-Za-z0-9_-]{2,32}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateCreateRequest(input: unknown): HandlerResult<CashAccountCreateRequest> {
  if (!isPlainObject(input)) {
    return invalid('request body must be an object');
  }
  const { tenantId, accountCode, accountName, currency, accountType } = input;
  if (!isNonEmptyString(tenantId)) {
    return invalid('tenantId is required', { field: 'tenantId' });
  }
  if (!isNonEmptyString(accountCode) || !ACCOUNT_CODE_RE.test(accountCode)) {
    return invalid('accountCode must match ^[A-Za-z0-9_-]{2,32}$', { field: 'accountCode' });
  }
  if (!isNonEmptyString(accountName) || accountName.trim().length > 128) {
    return invalid('accountName is required and must be <= 128 chars', { field: 'accountName' });
  }
  if (!isNonEmptyString(currency) || !CURRENCY_RE.test(currency)) {
    return invalid('currency must be a 3-letter ISO code', { field: 'currency' });
  }
  if (typeof accountType !== 'string' || !ACCOUNT_TYPES.includes(accountType as CashAccountCreateRequest['accountType'])) {
    return invalid('accountType must be one of CASH|BANK|VIRTUAL', { field: 'accountType' });
  }
  const bankName = input.bankName;
  if (bankName !== undefined && bankName !== null && typeof bankName !== 'string') {
    return invalid('bankName must be a string', { field: 'bankName' });
  }
  const bankAccountNo = input.bankAccountNo;
  if (bankAccountNo !== undefined && bankAccountNo !== null && typeof bankAccountNo !== 'string') {
    return invalid('bankAccountNo must be a string', { field: 'bankAccountNo' });
  }
  if (accountType === 'BANK' && !isNonEmptyString(bankAccountNo)) {
    return invalid('bankAccountNo is required for BANK accounts', { field: 'bankAccountNo' });
  }
  const openingBalance = input.openingBalance;
  if (openingBalance !== undefined && openingBalance !== null) {
    if (typeof openingBalance !== 'number' || !Number.isFinite(openingBalance)) {
      return invalid('openingBalance must be a finite number', { field: 'openingBalance' });
    }
  }
  const remark = input.remark;
  if (remark !== undefined && remark !== null && typeof remark !== 'string') {
    return invalid('remark must be a string', { field: 'remark' });
  }
  if (typeof remark === 'string' && remark.length > 512) {
    return invalid('remark must be <= 512 chars', { field: 'remark' });
  }

  return {
    ok: true,
    value: {
      tenantId: tenantId.trim(),
      accountCode: accountCode.trim(),
      accountName: accountName.trim(),
      currency,
      accountType: accountType as CashAccountCreateRequest['accountType'],
      bankName: typeof bankName === 'string' && bankName.trim().length > 0 ? bankName.trim() : undefined,
      bankAccountNo:
        typeof bankAccountNo === 'string' && bankAccountNo.trim().length > 0
          ? bankAccountNo.trim()
          : undefined,
      openingBalance: typeof openingBalance === 'number' ? openingBalance : 0,
      remark: typeof remark === 'string' && remark.trim().length > 0 ? remark.trim() : undefined,
    },
  };
}

export async function createCashAccount(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<CashAccountCreateResponse>> {
  const validated = validateCreateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const idGenerator: IdGenerator = deps.idGenerator ?? { next: () => randomUUID() };
  const clock: Clock = deps.clock ?? { now: () => new Date() };

  try {
    const existing = await deps.repo.findByTenantAndCode(req.tenantId, req.accountCode);
    if (existing) {
      return {
        ok: false,
        error: {
          code: 'DUPLICATE_ACCOUNT_CODE',
          message: 'cash account with the same accountCode already exists',
          details: { tenantId: req.tenantId, accountCode: req.accountCode, existingId: existing.id },
        },
      };
    }

    const record: CashAccountRecord = {
      id: idGenerator.next(),
      tenantId: req.tenantId,
      accountCode: req.accountCode,
      accountName: req.accountName,
      currency: req.currency,
      accountType: req.accountType,
      bankName: req.bankName ?? null,
      bankAccountNo: req.bankAccountNo ?? null,
      openingBalance: req.openingBalance ?? 0,
      remark: req.remark ?? null,
      status: 'ACTIVE',
      createdAt: clock.now().toISOString(),
    };

    const inserted = await deps.repo.insert(record);
    return { ok: true, value: { code: 'OK', data: inserted } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export function createInMemoryRepo(): CashAccountRepo {
  const store = new Map<string, CashAccountRecord>();
  const key = (tenantId: string, accountCode: string): string => `${tenantId}::${accountCode}`;
  return {
    async findByTenantAndCode(tenantId: string, accountCode: string): Promise<CashAccountRecord | null> {
      return store.get(key(tenantId, accountCode)) ?? null;
    },
    async insert(record: CashAccountRecord): Promise<CashAccountRecord> {
      const k = key(record.tenantId, record.accountCode);
      if (store.has(k)) {
        throw new Error('duplicate key');
      }
      store.set(k, record);
      return record;
    },
  };
}
