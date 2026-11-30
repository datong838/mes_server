import { randomUUID } from 'node:crypto';

/**
 * quote.supersede — 报价单版本替代（supersede）
 *
 * 分层：handler（校验+编排） / service（业务） / repo（数据访问）
 * 全部合并在本文件内，但职责边界清晰。
 *
 * 错误码：
 *  - QUOTE_INVALID_ARGUMENT   入参非法
 *  - QUOTE_NOT_FOUND          目标报价单不存在
 *  - QUOTE_ALREADY_SUPERSEDED 目标报价单已被替代（幂等冲突）
 *  - QUOTE_VERSION_CONFLICT   乐观锁版本冲突
 *  - QUOTE_INTERNAL           内部错误
 */

export type QuoteStatus = 'draft' | 'active' | 'superseded' | 'archived';

export interface QuoteRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly quoteNo: string;
  readonly version: number;
  readonly status: QuoteStatus;
  readonly supersededBy: string | null;
  readonly updatedAt: string;
}

export interface SupersedeRequest {
  readonly tenantId: string;
  readonly quoteId: string;
  /** 期望被替代的当前版本号，用于乐观锁 */
  readonly expectedVersion: number;
  /** 幂等键：同一 key 重复提交返回同一结果 */
  readonly idempotencyKey: string;
  /** 新版本报价单编号（可选，缺省由服务端生成） */
  readonly newQuoteNo?: string;
  /** 操作人 */
  readonly operatorId: string;
}

export interface SupersedeResponse {
  readonly supersededQuoteId: string;
  readonly newQuoteId: string;
  readonly newQuoteNo: string;
  readonly newVersion: number;
  readonly status: 'superseded';
  readonly idempotentReplay: boolean;
}

export type QuoteErrorCode =
  | 'QUOTE_INVALID_ARGUMENT'
  | 'QUOTE_NOT_FOUND'
  | 'QUOTE_ALREADY_SUPERSEDED'
  | 'QUOTE_VERSION_CONFLICT'
  | 'QUOTE_INTERNAL';

export class QuoteError extends Error {
  public readonly code: QuoteErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: QuoteErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'QuoteError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: QuoteError };

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface QuoteRepo {
  findById(tenantId: string, quoteId: string): Promise<QuoteRecord | null>;
  findByIdempotencyKey(tenantId: string, key: string): Promise<SupersedeResponse | null>;
  /** 原子地把旧单置为 superseded 并插入新单；版本不匹配时返回 null */
  supersedeAtomic(input: {
    tenantId: string;
    oldQuoteId: string;
    expectedVersion: number;
    newQuoteId: string;
    newQuoteNo: string;
    newVersion: number;
    idempotencyKey: string;
    operatorId: string;
    now: string;
  }): Promise<SupersedeResponse | null>;
}

export class InMemoryQuoteRepo implements QuoteRepo {
  private readonly quotes = new Map<string, QuoteRecord>();
  private readonly idempotency = new Map<string, SupersedeResponse>();

  private quoteKey(tenantId: string, quoteId: string): string {
    return `${tenantId}::${quoteId}`;
  }

  private idemKey(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  seed(record: QuoteRecord): void {
    this.quotes.set(this.quoteKey(record.tenantId, record.id), record);
  }

  async findById(tenantId: string, quoteId: string): Promise<QuoteRecord | null> {
    return this.quotes.get(this.quoteKey(tenantId, quoteId)) ?? null;
  }

  async findByIdempotencyKey(tenantId: string, key: string): Promise<SupersedeResponse | null> {
    return this.idempotency.get(this.idemKey(tenantId, key)) ?? null;
  }

  async supersedeAtomic(input: {
    tenantId: string;
    oldQuoteId: string;
    expectedVersion: number;
    newQuoteId: string;
    newQuoteNo: string;
    newVersion: number;
    idempotencyKey: string;
    operatorId: string;
    now: string;
  }): Promise<SupersedeResponse | null> {
    const oldKey = this.quoteKey(input.tenantId, input.oldQuoteId);
    const old = this.quotes.get(oldKey);
    if (old === undefined) {
      return null;
    }
    if (old.version !== input.expectedVersion || old.status === 'superseded') {
      return null;
    }

    const supersededOld: QuoteRecord = {
      ...old,
      status: 'superseded',
      supersededBy: input.newQuoteId,
      updatedAt: input.now,
    };
    const created: QuoteRecord = {
      id: input.newQuoteId,
      tenantId: input.tenantId,
      quoteNo: input.newQuoteNo,
      version: input.newVersion,
      status: 'draft',
      supersededBy: null,
      updatedAt: input.now,
    };

    this.quotes.set(oldKey, supersededOld);
    this.quotes.set(this.quoteKey(input.tenantId, created.id), created);

    const response: SupersedeResponse = {
      supersededQuoteId: old.id,
      newQuoteId: created.id,
      newQuoteNo: created.quoteNo,
      newVersion: created.version,
      status: 'superseded',
      idempotentReplay: false,
    };
    this.idempotency.set(this.idemKey(input.tenantId, input.idempotencyKey), response);
    return response;
  }
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const QUOTE_NO_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(raw: unknown): SupersedeRequest {
  if (typeof raw !== 'object' || raw === null) {
    throw new QuoteError('QUOTE_INVALID_ARGUMENT', 'request body must be an object');
  }
  const body = raw as Record<string, unknown>;

  const { tenantId, quoteId, expectedVersion, idempotencyKey, operatorId, newQuoteNo } = body;

  if (!isNonEmptyString(tenantId) || !ID_PATTERN.test(tenantId)) {
    throw new QuoteError('QUOTE_INVALID_ARGUMENT', 'tenantId is invalid', { field: 'tenantId' });
  }
  if (!isNonEmptyString(quoteId) || !ID_PATTERN.test(quoteId)) {
    throw new QuoteError('QUOTE_INVALID_ARGUMENT', 'quoteId is invalid', { field: 'quoteId' });
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new QuoteError('QUOTE_INVALID_ARGUMENT', 'expectedVersion must be a positive integer', {
      field: 'expectedVersion',
    });
  }
  if (!isNonEmptyString(idempotencyKey) || idempotencyKey.length > 128) {
    throw new QuoteError('QUOTE_INVALID_ARGUMENT', 'idempotencyKey is invalid', {
      field: 'idempotencyKey',
    });
  }
  if (!isNonEmptyString(operatorId) || !ID_PATTERN.test(operatorId)) {
    throw new QuoteError('QUOTE_INVALID_ARGUMENT', 'operatorId is invalid', { field: 'operatorId' });
  }
  if (newQuoteNo !== undefined && (!isNonEmptyString(newQuoteNo) || !QUOTE_NO_PATTERN.test(newQuoteNo))) {
    throw new QuoteError('QUOTE_INVALID_ARGUMENT', 'newQuoteNo is invalid', { field: 'newQuoteNo' });
  }

  const req: SupersedeRequest = {
    tenantId,
    quoteId,
    expectedVersion,
    idempotencyKey,
    operatorId,
    ...(newQuoteNo !== undefined ? { newQuoteNo } : {}),
  };
  return req;
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export class QuoteSupersedeService {
  constructor(
    private readonly repo: QuoteRepo,
    private readonly clock: Clock = { now: () => new Date() },
    private readonly ids: IdGenerator = { next: () => randomUUID() },
  ) {}

  async supersede(req: SupersedeRequest): Promise<SupersedeResponse> {
    // 幂等：先查幂等键
    const replay = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay !== null) {
      return { ...replay, idempotentReplay: true };
    }

    const existing = await this.repo.findById(req.tenantId, req.quoteId);
    if (existing === null) {
      throw new QuoteError('QUOTE_NOT_FOUND', 'quote not found', { quoteId: req.quoteId });
    }
    if (existing.status === 'superseded') {
      throw new QuoteError('QUOTE_ALREADY_SUPERSEDED', 'quote already superseded', {
        quoteId: req.quoteId,
        supersededBy: existing.supersededBy,
      });
    }
    if (existing.version !== req.expectedVersion) {
      throw new QuoteError('QUOTE_VERSION_CONFLICT', 'quote version conflict', {
        expectedVersion: req.expectedVersion,
        actualVersion: existing.version,
      });
    }

    const newQuoteId = this.ids.next();
    const newQuoteNo = req.newQuoteNo ?? `${existing.quoteNo}-v${existing.version + 1}`;
    const now = this.clock.now().toISOString();

    const result = await this.repo.supersedeAtomic({
      tenantId: req.tenantId,
      oldQuoteId: req.quoteId,
      expectedVersion: req.expectedVersion,
      newQuoteId,
      newQuoteNo,
      newVersion: existing.version + 1,
      idempotencyKey: req.idempotencyKey,
      operatorId: req.operatorId,
      now,
    });

    if (result === null) {
      // 并发下被抢先替代或版本变化
      const after = await this.repo.findById(req.tenantId, req.quoteId);
      if (after !== null && after.status === 'superseded') {
        throw new QuoteError('QUOTE_ALREADY_SUPERSEDED', 'quote already superseded', {
          quoteId: req.quoteId,
          supersededBy: after.supersededBy,
        });
      }
      throw new QuoteError('QUOTE_VERSION_CONFLICT', 'quote version conflict during atomic supersede', {
        quoteId: req.quoteId,
        expectedVersion: req.expectedVersion,
      });
    }

    return result;
  }
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export interface HandlerContext {
  readonly repo: QuoteRepo;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
}

export interface HandlerResult {
  readonly status: number;
  readonly body: SupersedeResponse | { code: QuoteErrorCode; message: string; details?: Record<string, unknown> };
}

export async function handleQuoteSupersede(raw: unknown, ctx: HandlerContext): Promise<HandlerResult> {
  let req: SupersedeRequest;
  try {
    req = validateRequest(raw);
  } catch (err) {
    if (err instanceof QuoteError) {
      return { status: 400, body: toErrorBody(err) };
    }
    return {
      status: 500,
      body: { code: 'QUOTE_INTERNAL', message: 'unexpected validation failure' },
    };
  }

  const service = new QuoteSupersedeService(ctx.repo, ctx.clock, ctx.ids);
  try {
    const value = await service.supersede(req);
    return { status: 200, body: value };
  } catch (err) {
    if (err instanceof QuoteError) {
      const status = statusForCode(err.code);
      return { status, body: toErrorBody(err) };
    }
    return { status: 500, body: { code: 'QUOTE_INTERNAL', message: 'internal error' } };
  }
}

function toErrorBody(err: QuoteError): { code: QuoteErrorCode; message: string; details?: Record<string, unknown> } {
  return err.details !== undefined
    ? { code: err.code, message: err.message, details: err.details }
    : { code: err.code, message: err.message };
}

function statusForCode(code: QuoteErrorCode): number {
  switch (code) {
    case 'QUOTE_INVALID_ARGUMENT':
      return 400;
    case 'QUOTE_NOT_FOUND':
      return 404;
    case 'QUOTE_ALREADY_SUPERSEDED':
    case 'QUOTE_VERSION_CONFLICT':
      return 409;
    case 'QUOTE_INTERNAL':
    default:
      return 500;
  }
}
