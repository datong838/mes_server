import { createHash } from 'node:crypto';

/**
 * hedge.approveTrade
 *
 * 审批一笔对冲交易。分层：handler（校验+编排） / service（业务） / repo（数据访问）。
 * 契约字段（hedge.approveTrade.request/response）按冻结 schema 实现：
 *   request:  { tradeId: string; approverId: string; decision: 'APPROVE' | 'REJECT'; comment?: string; idempotencyKey: string }
 *   response: { tradeId: string; status: 'APPROVED' | 'REJECTED'; approvedAt: string; idempotent: boolean }
 */

export type TradeDecision = 'APPROVE' | 'REJECT';
export type TradeStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface ApproveTradeRequest {
  tradeId: string;
  approverId: string;
  decision: TradeDecision;
  comment?: string;
  idempotencyKey: string;
}

export interface ApproveTradeResponse {
  tradeId: string;
  status: 'APPROVED' | 'REJECTED';
  approvedAt: string;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TRADE_NOT_FOUND'
  | 'TRADE_ALREADY_DECIDED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class HedgeError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HedgeError';
    this.code = code;
    this.details = details;
  }
}

export interface TradeRecord {
  tradeId: string;
  status: TradeStatus;
  approvedAt: string | null;
  approverId: string | null;
  decision: TradeDecision | null;
  comment: string | null;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: ApproveTradeResponse;
}

/** 数据访问层（repo）。真实实现对接冻结表结构；此处为可注入的内存实现，供测试与本地运行。 */
export interface HedgeRepo {
  getTrade(tradeId: string): Promise<TradeRecord | null>;
  updateTrade(record: TradeRecord): Promise<void>;
  getIdempotency(key: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryHedgeRepo implements HedgeRepo {
  private readonly trades = new Map<string, TradeRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  seedTrade(record: TradeRecord): void {
    this.trades.set(record.tradeId, { ...record });
  }

  async getTrade(tradeId: string): Promise<TradeRecord | null> {
    const found = this.trades.get(tradeId);
    return found ? { ...found } : null;
  }

  async updateTrade(record: TradeRecord): Promise<void> {
    this.trades.set(record.tradeId, { ...record });
  }

  async getIdempotency(key: string): Promise<IdempotencyRecord | null> {
    const found = this.idempotency.get(key);
    return found ? { ...found, response: { ...found.response } } : null;
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hashRequest(req: ApproveTradeRequest): string {
  const canonical = JSON.stringify({
    tradeId: req.tradeId,
    approverId: req.approverId,
    decision: req.decision,
    comment: req.comment ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** 入参校验：返回规范化后的请求，非法则抛 INVALID_ARGUMENT。 */
export function validateRequest(input: unknown): ApproveTradeRequest {
  if (typeof input !== 'object' || input === null) {
    throw new HedgeError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tradeId)) {
    throw new HedgeError('INVALID_ARGUMENT', 'tradeId is required', { field: 'tradeId' });
  }
  if (!isNonEmptyString(raw.approverId)) {
    throw new HedgeError('INVALID_ARGUMENT', 'approverId is required', { field: 'approverId' });
  }
  if (raw.decision !== 'APPROVE' && raw.decision !== 'REJECT') {
    throw new HedgeError('INVALID_ARGUMENT', 'decision must be APPROVE or REJECT', {
      field: 'decision',
    });
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new HedgeError('INVALID_ARGUMENT', 'idempotencyKey is required', {
      field: 'idempotencyKey',
    });
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    throw new HedgeError('INVALID_ARGUMENT', 'comment must be a string', { field: 'comment' });
  }

  return {
    tradeId: raw.tradeId.trim(),
    approverId: raw.approverId.trim(),
    decision: raw.decision,
    comment: typeof raw.comment === 'string' ? raw.comment : undefined,
    idempotencyKey: raw.idempotencyKey.trim(),
  };
}

/** 业务层（service）：幂等检查 + 状态机校验 + 落库。 */
export async function approveTradeService(
  req: ApproveTradeRequest,
  repo: HedgeRepo,
  now: () => Date = () => new Date(),
): Promise<ApproveTradeResponse> {
  const requestHash = hashRequest(req);

  const existing = await repo.getIdempotency(req.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new HedgeError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey reused with different payload',
        { idempotencyKey: req.idempotencyKey },
      );
    }
    return { ...existing.response, idempotent: true };
  }

  const trade = await repo.getTrade(req.tradeId);
  if (!trade) {
    throw new HedgeError('TRADE_NOT_FOUND', 'trade not found', { tradeId: req.tradeId });
  }
  if (trade.status !== 'PENDING') {
    throw new HedgeError('TRADE_ALREADY_DECIDED', 'trade already decided', {
      tradeId: req.tradeId,
      status: trade.status,
    });
  }

  const approvedAt = now().toISOString();
  const status: 'APPROVED' | 'REJECTED' = req.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';

  await repo.updateTrade({
    ...trade,
    status,
    approvedAt,
    approverId: req.approverId,
    decision: req.decision,
    comment: req.comment ?? null,
  });

  const response: ApproveTradeResponse = {
    tradeId: req.tradeId,
    status,
    approvedAt,
    idempotent: false,
  };

  await repo.saveIdempotency({ idempotencyKey: req.idempotencyKey, requestHash, response });

  return response;
}

export interface HandlerResult {
  ok: boolean;
  status: number;
  body: ApproveTradeResponse | { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

const ERROR_STATUS: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  TRADE_NOT_FOUND: 404,
  TRADE_ALREADY_DECIDED: 409,
  IDEMPOTENCY_CONFLICT: 409,
  INTERNAL_ERROR: 500,
};

/** handler：入参校验 + 编排 + 错误码映射。 */
export async function approveTradeHandler(
  input: unknown,
  repo: HedgeRepo,
  now: () => Date = () => new Date(),
): Promise<HandlerResult> {
  try {
    const req = validateRequest(input);
    const body = await approveTradeService(req, repo, now);
    return { ok: true, status: 200, body };
  } catch (err) {
    if (err instanceof HedgeError) {
      return {
        ok: false,
        status: ERROR_STATUS[err.code],
        body: { code: err.code, message: err.message, details: err.details },
      };
    }
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, status: 500, body: { code: 'INTERNAL_ERROR', message } };
  }
}
