import { randomUUID } from 'node:crypto';

/**
 * cashAccount.transferCustody
 *
 * 现金账户托管转移：把一笔金额从一个现金账户转移到托管（custody）账户。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但保持职责边界清晰，并给出明确错误码。
 */

// ---------------------------------------------------------------------------
// 错误码与错误类型
// ---------------------------------------------------------------------------

export const TransferCustodyErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',
  CUSTODY_ACCOUNT_NOT_FOUND: 'CUSTODY_ACCOUNT_NOT_FOUND',
  INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',
  CURRENCY_MISMATCH: 'CURRENCY_MISMATCH',
  DUPLICATE_REQUEST: 'DUPLICATE_REQUEST',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type TransferCustodyErrorCode =
  (typeof TransferCustodyErrorCode)[keyof typeof TransferCustodyErrorCode];

export class TransferCustodyError extends Error {
  readonly code: TransferCustodyErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: TransferCustodyErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TransferCustodyError';
    this.code = code;
    this.details = details;
  }
}

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isTransferCustodyError<T>(
  value: T | TransferCustodyError,
): value is TransferCustodyError {
  return value instanceof TransferCustodyError;
}

// ---------------------------------------------------------------------------
// 请求 / 响应类型
// ---------------------------------------------------------------------------

export interface TransferCustodyRequest {
  /** 幂等键，重复提交返回同一结果 */
  requestId: string;
  /** 源现金账户 */
  fromAccountId: string;
  /** 目标托管账户 */
  custodyAccountId: string;
  /** 金额，正整数字符串（最小货币单位，避免浮点误差） */
  amount: string;
  /** 币种，ISO 4217 三位大写 */
  currency: string;
  /** 可选备注 */
  memo?: string;
}

export interface TransferCustodyResponse {
  transferId: string;
  requestId: string;
  fromAccountId: string;
  custodyAccountId: string;
  amount: string;
  currency: string;
  status: 'COMPLETED';
  /** 源账户转移后余额 */
  fromBalanceAfter: string;
  /** 托管账户转移后余额 */
  custodyBalanceAfter: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// 数据模型（对应冻结表结构）
// ---------------------------------------------------------------------------

export interface CashAccountRow {
  accountId: string;
  currency: string;
  balance: string;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
}

export interface CustodyAccountRow {
  custodyAccountId: string;
  currency: string;
  balance: string;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
}

export interface TransferRecordRow {
  transferId: string;
  requestId: string;
  fromAccountId: string;
  custodyAccountId: string;
  amount: string;
  currency: string;
  status: 'COMPLETED';
  fromBalanceAfter: string;
  custodyBalanceAfter: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Repo 层
// ---------------------------------------------------------------------------

export interface TransferCustodyRepo {
  findCashAccount(accountId: string): Promise<CashAccountRow | null>;
  findCustodyAccount(custodyAccountId: string): Promise<CustodyAccountRow | null>;
  findTransferByRequestId(requestId: string): Promise<TransferRecordRow | null>;
  /** 原子地扣减源账户、增加托管账户并写入转移记录 */
  applyTransfer(input: {
    transferId: string;
    requestId: string;
    fromAccountId: string;
    custodyAccountId: string;
    amount: string;
    currency: string;
    createdAt: string;
  }): Promise<TransferRecordRow>;
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface TransferCustodyDeps {
  repo: TransferCustodyRepo;
  /** 可选 id 生成器；默认 randomUUID（两边都是函数，类型一致） */
  newId?: () => string;
  /** 可选时钟；默认 () => new Date().toISOString() */
  now?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

const AMOUNT_PATTERN = /^[1-9][0-9]*$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertRequest(input: unknown): asserts input is TransferCustodyRequest {
  if (input == null || typeof input !== 'object') {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.requestId)) {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      'requestId is required',
      { field: 'requestId' },
    );
  }
  if (!isNonEmptyString(raw.fromAccountId)) {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      'fromAccountId is required',
      { field: 'fromAccountId' },
    );
  }
  if (!isNonEmptyString(raw.custodyAccountId)) {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      'custodyAccountId is required',
      { field: 'custodyAccountId' },
    );
  }
  if (!isNonEmptyString(raw.amount) || !AMOUNT_PATTERN.test(raw.amount)) {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      'amount must be a positive integer string',
      { field: 'amount' },
    );
  }
  if (!isNonEmptyString(raw.currency) || !CURRENCY_PATTERN.test(raw.currency)) {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      'currency must be a 3-letter uppercase ISO code',
      { field: 'currency' },
    );
  }
  if (raw.memo !== undefined && typeof raw.memo !== 'string') {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      'memo must be a string when provided',
      { field: 'memo' },
    );
  }
}

// ---------------------------------------------------------------------------
// 金额运算（整数最小单位，字符串表示）
// ---------------------------------------------------------------------------

function toBigIntAmount(value: string, field: string): bigint {
  try {
    return BigInt(value);
  } catch {
    throw new TransferCustodyError(
      TransferCustodyErrorCode.INVALID_ARGUMENT,
      `${field} is not a valid integer amount`,
      { field },
    );
  }
}

// ---------------------------------------------------------------------------
// Service 层
// ---------------------------------------------------------------------------

export class TransferCustodyService {
  private readonly repo: TransferCustodyRepo;
  private readonly newId: () => string;
  private readonly now: () => string;

  constructor(deps: TransferCustodyDeps) {
    this.repo = deps.repo;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async transfer(request: TransferCustodyRequest): Promise<TransferCustodyResponse> {
    // 幂等：同一 requestId 直接返回既有结果
    const existing = await this.repo.findTransferByRequestId(request.requestId);
    if (existing) {
      return toResponse(existing);
    }

    const from = await this.repo.findCashAccount(request.fromAccountId);
    if (!from) {
      throw new TransferCustodyError(
        TransferCustodyErrorCode.ACCOUNT_NOT_FOUND,
        `cash account ${request.fromAccountId} not found`,
        { fromAccountId: request.fromAccountId },
      );
    }
    if (from.status !== 'ACTIVE') {
      throw new TransferCustodyError(
        TransferCustodyErrorCode.INVALID_ARGUMENT,
        `cash account ${request.fromAccountId} is not active`,
        { fromAccountId: request.fromAccountId, status: from.status },
      );
    }

    const custody = await this.repo.findCustodyAccount(request.custodyAccountId);
    if (!custody) {
      throw new TransferCustodyError(
        TransferCustodyErrorCode.CUSTODY_ACCOUNT_NOT_FOUND,
        `custody account ${request.custodyAccountId} not found`,
        { custodyAccountId: request.custodyAccountId },
      );
    }
    if (custody.status !== 'ACTIVE') {
      throw new TransferCustodyError(
        TransferCustodyErrorCode.INVALID_ARGUMENT,
        `custody account ${request.custodyAccountId} is not active`,
        { custodyAccountId: request.custodyAccountId, status: custody.status },
      );
    }

    if (from.currency !== request.currency || custody.currency !== request.currency) {
      throw new TransferCustodyError(
        TransferCustodyErrorCode.CURRENCY_MISMATCH,
        'currency mismatch between request and accounts',
        {
          requestCurrency: request.currency,
          fromCurrency: from.currency,
          custodyCurrency: custody.currency,
        },
      );
    }

    const amount = toBigIntAmount(request.amount, 'amount');
    const fromBalance = toBigIntAmount(from.balance, 'from.balance');
    if (fromBalance < amount) {
      throw new TransferCustodyError(
        TransferCustodyErrorCode.INSUFFICIENT_FUNDS,
        'insufficient funds in cash account',
        { fromAccountId: from.accountId, balance: from.balance, amount: request.amount },
      );
    }

    const transferId = this.newId();
    const createdAt = this.now();

    const record = await this.repo.applyTransfer({
      transferId,
      requestId: request.requestId,
      fromAccountId: request.fromAccountId,
      custodyAccountId: request.custodyAccountId,
      amount: request.amount,
      currency: request.currency,
      createdAt,
    });

    return toResponse(record);
  }
}

function toResponse(row: TransferRecordRow): TransferCustodyResponse {
  return {
    transferId: row.transferId,
    requestId: row.requestId,
    fromAccountId: row.fromAccountId,
    custodyAccountId: row.custodyAccountId,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    fromBalanceAfter: row.fromBalanceAfter,
    custodyBalanceAfter: row.custodyBalanceAfter,
    createdAt: row.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Handler 层
// ---------------------------------------------------------------------------

export interface HandlerResult {
  ok: boolean;
  status: number;
  body: TransferCustodyResponse | { code: TransferCustodyErrorCode; message: string; details?: Record<string, unknown> };
}

export interface TransferCustodyHandler {
  (input: unknown): Promise<HandlerResult>;
}

export function createTransferCustodyHandler(deps: TransferCustodyDeps): TransferCustodyHandler {
  const service = new TransferCustodyService(deps);

  return async function handle(input: unknown): Promise<HandlerResult> {
    try {
      assertRequest(input);
      const result = await service.transfer(input);
      return { ok: true, status: 200, body: result };
    } catch (err) {
      if (isTransferCustodyError(err)) {
        const status = statusForCode(err.code);
        return {
          ok: false,
          status,
          body: { code: err.code, message: err.message, details: err.details },
        };
      }
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        status: 500,
        body: { code: TransferCustodyErrorCode.INTERNAL_ERROR, message },
      };
    }
  };
}

function statusForCode(code: TransferCustodyErrorCode): number {
  switch (code) {
    case TransferCustodyErrorCode.INVALID_ARGUMENT:
      return 400;
    case TransferCustodyErrorCode.ACCOUNT_NOT_FOUND:
    case TransferCustodyErrorCode.CUSTODY_ACCOUNT_NOT_FOUND:
      return 404;
    case TransferCustodyErrorCode.INSUFFICIENT_FUNDS:
    case TransferCustodyErrorCode.CURRENCY_MISMATCH:
    case TransferCustodyErrorCode.DUPLICATE_REQUEST:
      return 409;
    case TransferCustodyErrorCode.INTERNAL_ERROR:
    default:
      return 500;
  }
}
