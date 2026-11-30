import { randomUUID } from 'node:crypto';

export type ReturnReceiveIsolatedStatus = 'RECEIVED' | 'REJECTED';

export interface ReturnReceiveIsolatedRequest {
  /** 幂等键：同一 key 重复提交返回首次结果 */
  idempotencyKey: string;
  /** 退货单号 */
  returnNo: string;
  /** 隔离原因码 */
  isolatedReasonCode: string;
  /** 隔离数量，必须为正整数 */
  quantity: number;
  /** 操作人 */
  operatorId: string;
  /** 备注，可选 */
  remark?: string;
}

export interface ReturnReceiveIsolatedResponse {
  isolatedId: string;
  returnNo: string;
  status: ReturnReceiveIsolatedStatus;
  quantity: number;
  isolatedReasonCode: string;
  operatorId: string;
  createdAt: string;
  idempotentReplay: boolean;
}

export type ReturnReceiveIsolatedErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RETURN_NOT_FOUND'
  | 'QUANTITY_EXCEEDED'
  | 'INTERNAL_ERROR';

export interface ReturnReceiveIsolatedError {
  code: ReturnReceiveIsolatedErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ReturnReceiveIsolatedResult =
  | { ok: true; data: ReturnReceiveIsolatedResponse }
  | { ok: false; error: ReturnReceiveIsolatedError };

/** 退货单只读视图（来自冻结表结构 return_order） */
export interface ReturnOrderRecord {
  returnNo: string;
  receivedQuantity: number;
  totalQuantity: number;
}

/** 隔离记录（写入 return_isolated 表） */
export interface ReturnIsolatedRecord {
  isolatedId: string;
  returnNo: string;
  status: ReturnReceiveIsolatedStatus;
  quantity: number;
  isolatedReasonCode: string;
  operatorId: string;
  remark: string | null;
  idempotencyKey: string;
  createdAt: string;
}

/** repo 层接口：数据访问抽象，便于测试注入 */
export interface ReturnReceiveIsolatedRepo {
  findReturnOrder(returnNo: string): Promise<ReturnOrderRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<ReturnIsolatedRecord | null>;
  insertIsolated(record: ReturnIsolatedRecord): Promise<void>;
}

const IDEMPOTENCY_KEY_MAX = 128;
const RETURN_NO_MAX = 64;
const REASON_CODE_MAX = 64;
const OPERATOR_ID_MAX = 64;
const REMARK_MAX = 512;

function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** handler 层：入参校验 */
export function validateRequest(
  input: unknown,
): { ok: true; value: ReturnReceiveIsolatedRequest } | { ok: false; error: ReturnReceiveIsolatedError } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.idempotencyKey, IDEMPOTENCY_KEY_MAX)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required and must be a non-empty string', details: { field: 'idempotencyKey' } },
    };
  }
  if (!isNonEmptyString(raw.returnNo, RETURN_NO_MAX)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'returnNo is required and must be a non-empty string', details: { field: 'returnNo' } },
    };
  }
  if (!isNonEmptyString(raw.isolatedReasonCode, REASON_CODE_MAX)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'isolatedReasonCode is required and must be a non-empty string', details: { field: 'isolatedReasonCode' } },
    };
  }
  if (!isPositiveInteger(raw.quantity)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'quantity must be a positive integer', details: { field: 'quantity' } },
    };
  }
  if (!isNonEmptyString(raw.operatorId, OPERATOR_ID_MAX)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required and must be a non-empty string', details: { field: 'operatorId' } },
    };
  }
  if (raw.remark !== undefined && raw.remark !== null) {
    if (typeof raw.remark !== 'string' || raw.remark.length > REMARK_MAX) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string within length limit', details: { field: 'remark' } },
      };
    }
  }

  const remark = typeof raw.remark === 'string' ? raw.remark : undefined;
  const value: ReturnReceiveIsolatedRequest = {
    idempotencyKey: raw.idempotencyKey,
    returnNo: raw.returnNo,
    isolatedReasonCode: raw.isolatedReasonCode,
    quantity: raw.quantity,
    operatorId: raw.operatorId,
  };
  if (remark !== undefined) {
    value.remark = remark;
  }
  return { ok: true, value };
}

function toResponse(record: ReturnIsolatedRecord, replay: boolean): ReturnReceiveIsolatedResponse {
  return {
    isolatedId: record.isolatedId,
    returnNo: record.returnNo,
    status: record.status,
    quantity: record.quantity,
    isolatedReasonCode: record.isolatedReasonCode,
    operatorId: record.operatorId,
    createdAt: record.createdAt,
    idempotentReplay: replay,
  };
}

/** service 层：业务编排 */
export class ReturnReceiveIsolatedService {
  constructor(
    private readonly repo: ReturnReceiveIsolatedRepo,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => randomUUID(),
  ) {}

  async execute(input: unknown): Promise<ReturnReceiveIsolatedResult> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const req = validated.value;

    try {
      const existing = await this.repo.findByIdempotencyKey(req.idempotencyKey);
      if (existing) {
        return { ok: true, data: toResponse(existing, true) };
      }

      const order = await this.repo.findReturnOrder(req.returnNo);
      if (!order) {
        return {
          ok: false,
          error: { code: 'RETURN_NOT_FOUND', message: `return order not found: ${req.returnNo}`, details: { returnNo: req.returnNo } },
        };
      }

      if (order.receivedQuantity + req.quantity > order.totalQuantity) {
        return {
          ok: false,
          error: {
            code: 'QUANTITY_EXCEEDED',
            message: 'isolated quantity exceeds remaining returnable quantity',
            details: {
              returnNo: req.returnNo,
              totalQuantity: order.totalQuantity,
              receivedQuantity: order.receivedQuantity,
              requestedQuantity: req.quantity,
            },
          },
        };
      }

      const record: ReturnIsolatedRecord = {
        isolatedId: this.newId(),
        returnNo: req.returnNo,
        status: 'RECEIVED',
        quantity: req.quantity,
        isolatedReasonCode: req.isolatedReasonCode,
        operatorId: req.operatorId,
        remark: req.remark ?? null,
        idempotencyKey: req.idempotencyKey,
        createdAt: this.now().toISOString(),
      };

      await this.repo.insertIsolated(record);
      return { ok: true, data: toResponse(record, false) };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  }
}

/** handler 层入口：校验 + 编排 */
export async function handleReturnReceiveIsolated(
  repo: ReturnReceiveIsolatedRepo,
  input: unknown,
): Promise<ReturnReceiveIsolatedResult> {
  const service = new ReturnReceiveIsolatedService(repo);
  return service.execute(input);
}
