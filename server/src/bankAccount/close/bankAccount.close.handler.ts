import { randomUUID } from 'node:crypto';

export type BankAccountStatus = 'ACTIVE' | 'FROZEN' | 'CLOSED';

export interface BankAccountRecord {
  accountId: string;
  tenantId: string;
  accountNo: string;
  status: BankAccountStatus;
  balanceCents: number;
  currency: string;
  closedAt: string | null;
  closeReason: string | null;
  version: number;
}

export interface CloseBankAccountRequest {
  tenantId: string;
  accountId: string;
  reason: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface CloseBankAccountResponse {
  accountId: string;
  status: BankAccountStatus;
  closedAt: string;
  closeReason: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_ALREADY_CLOSED'
  | 'ACCOUNT_NOT_CLOSABLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface BankAccountRepo {
  findById(tenantId: string, accountId: string): Promise<BankAccountRecord | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ requestHash: string; response: CloseBankAccountResponse } | null>;
  saveIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
    requestHash: string,
    response: CloseBankAccountResponse,
  ): Promise<void>;
  closeAccount(
    tenantId: string,
    accountId: string,
    expectedVersion: number,
    reason: string,
    closedAt: string,
  ): Promise<BankAccountRecord | null>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: BankAccountRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const MAX_REASON_LENGTH = 500;
const MIN_REASON_LENGTH = 2;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hashRequest(req: CloseBankAccountRequest): string {
  return [req.tenantId, req.accountId, req.reason.trim(), req.operatorId].join('|');
}

function validateRequest(input: unknown): HandlerResult<CloseBankAccountRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  if (!isNonEmptyString(raw.tenantId)) missing.push('tenantId');
  if (!isNonEmptyString(raw.accountId)) missing.push('accountId');
  if (!isNonEmptyString(raw.reason)) missing.push('reason');
  if (!isNonEmptyString(raw.idempotencyKey)) missing.push('idempotencyKey');
  if (!isNonEmptyString(raw.operatorId)) missing.push('operatorId');
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'missing or empty required fields',
        details: { fields: missing },
      },
    };
  }
  const reason = (raw.reason as string).trim();
  if (reason.length < MIN_REASON_LENGTH || reason.length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `reason length must be between ${MIN_REASON_LENGTH} and ${MAX_REASON_LENGTH}`,
        details: { length: reason.length },
      },
    };
  }
  return {
    ok: true,
    data: {
      tenantId: (raw.tenantId as string).trim(),
      accountId: (raw.accountId as string).trim(),
      reason,
      idempotencyKey: (raw.idempotencyKey as string).trim(),
      operatorId: (raw.operatorId as string).trim(),
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export async function closeBankAccount(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<CloseBankAccountResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;
  const requestHash = hashRequest(req);

  try {
    const replay = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.requestHash !== requestHash) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key reused with different request payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: { ...replay.response, idempotentReplay: true } };
    }

    const account = await deps.repo.findById(req.tenantId, req.accountId);
    if (!account) {
      return {
        ok: false,
        error: {
          code: 'ACCOUNT_NOT_FOUND',
          message: 'bank account not found',
          details: { accountId: req.accountId },
        },
      };
    }
    if (account.status === 'CLOSED') {
      return {
        ok: false,
        error: {
          code: 'ACCOUNT_ALREADY_CLOSED',
          message: 'bank account is already closed',
          details: { accountId: req.accountId, closedAt: account.closedAt },
        },
      };
    }
    if (account.balanceCents !== 0) {
      return {
        ok: false,
        error: {
          code: 'ACCOUNT_NOT_CLOSABLE',
          message: 'bank account balance must be zero before closing',
          details: { accountId: req.accountId, balanceCents: account.balanceCents },
        },
      };
    }

    const closedAt = clock.now().toISOString();
    const updated = await deps.repo.closeAccount(
      req.tenantId,
      req.accountId,
      account.version,
      req.reason,
      closedAt,
    );
    if (!updated) {
      return {
        ok: false,
        error: {
          code: 'ACCOUNT_NOT_CLOSABLE',
          message: 'concurrent modification detected, please retry',
          details: { accountId: req.accountId, expectedVersion: account.version },
        },
      };
    }

    const response: CloseBankAccountResponse = {
      accountId: updated.accountId,
      status: updated.status,
      closedAt: updated.closedAt ?? closedAt,
      closeReason: updated.closeReason ?? req.reason,
      idempotentReplay: false,
    };

    await deps.repo.saveIdempotencyKey(
      req.tenantId,
      req.idempotencyKey,
      requestHash,
      response,
    );

    void idGenerator;
    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export default closeBankAccount;
