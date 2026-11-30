import { randomUUID } from 'node:crypto';

/**
 * order.applyApprovedChange
 *
 * 业务：将一条已审批通过的变更单应用到订单上（幂等）。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但保持清晰边界与错误码。
 */

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type OrderStatus = 'draft' | 'pending' | 'approved' | 'cancelled';

export interface OrderRecord {
  orderId: string;
  tenantId: string;
  status: OrderStatus;
  version: number;
  amount: number;
  currency: string;
  updatedAt: string;
}

export interface ChangeRecord {
  changeId: string;
  orderId: string;
  tenantId: string;
  approved: boolean;
  applied: boolean;
  /** 变更后金额 */
  nextAmount: number;
  /** 变更后币种 */
  nextCurrency: string;
  createdAt: string;
}

export interface ApplyApprovedChangeRequest {
  tenantId: string;
  orderId: string;
  changeId: string;
  /** 幂等键，重复提交返回同一结果 */
  idempotencyKey: string;
}

export interface ApplyApprovedChangeResponse {
  orderId: string;
  changeId: string;
  status: OrderStatus;
  version: number;
  amount: number;
  currency: string;
  appliedAt: string;
  /** 是否为幂等重放（true 表示此前已应用过） */
  replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'CHANGE_NOT_FOUND'
  | 'CHANGE_NOT_APPROVED'
  | 'CHANGE_ORDER_MISMATCH'
  | 'ORDER_STATE_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

// ---------------------------------------------------------------------------
// 类型守卫（入参泛型化，避免收窄失败）
// ---------------------------------------------------------------------------

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

// ---------------------------------------------------------------------------
// Repo 层（内存实现，接口按冻结表结构）
// ---------------------------------------------------------------------------

export interface OrderRepo {
  findOrder(tenantId: string, orderId: string): Promise<OrderRecord | null>;
  saveOrder(order: OrderRecord): Promise<void>;
}

export interface ChangeRepo {
  findChange(tenantId: string, changeId: string): Promise<ChangeRecord | null>;
  markApplied(tenantId: string, changeId: string, appliedAt: string): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<ApplyApprovedChangeResponse | null>;
  put(tenantId: string, key: string, value: ApplyApprovedChangeResponse): Promise<void>;
}

export class InMemoryOrderRepo implements OrderRepo {
  private readonly orders = new Map<string, OrderRecord>();

  private key(tenantId: string, orderId: string): string {
    return `${tenantId}::${orderId}`;
  }

  async findOrder(tenantId: string, orderId: string): Promise<OrderRecord | null> {
    return this.orders.get(this.key(tenantId, orderId)) ?? null;
  }

  async saveOrder(order: OrderRecord): Promise<void> {
    this.orders.set(this.key(order.tenantId, order.orderId), { ...order });
  }

  seed(order: OrderRecord): void {
    this.orders.set(this.key(order.tenantId, order.orderId), { ...order });
  }
}

export class InMemoryChangeRepo implements ChangeRepo {
  private readonly changes = new Map<string, ChangeRecord>();

  private key(tenantId: string, changeId: string): string {
    return `${tenantId}::${changeId}`;
  }

  async findChange(tenantId: string, changeId: string): Promise<ChangeRecord | null> {
    return this.changes.get(this.key(tenantId, changeId)) ?? null;
  }

  async markApplied(tenantId: string, changeId: string, appliedAt: string): Promise<void> {
    const existing = this.changes.get(this.key(tenantId, changeId));
    if (existing) {
      this.changes.set(this.key(tenantId, changeId), {
        ...existing,
        applied: true,
        createdAt: existing.createdAt,
      });
    }
    void appliedAt;
  }

  seed(change: ChangeRecord): void {
    this.changes.set(this.key(change.tenantId, change.changeId), { ...change });
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, ApplyApprovedChangeResponse>();

  private key(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  async get(tenantId: string, key: string): Promise<ApplyApprovedChangeResponse | null> {
    return this.store.get(this.key(tenantId, key)) ?? null;
  }

  async put(tenantId: string, key: string, value: ApplyApprovedChangeResponse): Promise<void> {
    this.store.set(this.key(tenantId, key), { ...value });
  }
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface HandlerDeps {
  orderRepo: OrderRepo;
  changeRepo: ChangeRepo;
  idempotencyRepo: IdempotencyRepo;
  newId?: () => string;
  now?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ApplyApprovedChangeRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' } };
  }
  if (!isNonEmptyString(raw.orderId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'orderId is required' } };
  }
  if (!isNonEmptyString(raw.changeId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'changeId is required' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  return {
    ok: true,
    data: {
      tenantId: raw.tenantId,
      orderId: raw.orderId,
      changeId: raw.changeId,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

// ---------------------------------------------------------------------------
// Service 层
// ---------------------------------------------------------------------------

export async function applyApprovedChangeService(
  req: ApplyApprovedChangeRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<ApplyApprovedChangeResponse>> {
  const now = deps.now ?? (() => new Date().toISOString());

  // 幂等：先查已应用结果
  const cached = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (cached) {
    if (cached.orderId !== req.orderId || cached.changeId !== req.changeId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different order/change',
        },
      };
    }
    return { ok: true, data: { ...cached, replayed: true } };
  }

  const order = await deps.orderRepo.findOrder(req.tenantId, req.orderId);
  if (!order) {
    return { ok: false, error: { code: 'ORDER_NOT_FOUND', message: `order ${req.orderId} not found` } };
  }

  const change = await deps.changeRepo.findChange(req.tenantId, req.changeId);
  if (!change) {
    return { ok: false, error: { code: 'CHANGE_NOT_FOUND', message: `change ${req.changeId} not found` } };
  }

  if (change.orderId !== req.orderId) {
    return {
      ok: false,
      error: { code: 'CHANGE_ORDER_MISMATCH', message: 'change does not belong to the given order' },
    };
  }

  if (!change.approved) {
    return {
      ok: false,
      error: { code: 'CHANGE_NOT_APPROVED', message: 'change is not approved' },
    };
  }

  if (order.status === 'cancelled') {
    return {
      ok: false,
      error: { code: 'ORDER_STATE_CONFLICT', message: 'cannot apply change to a cancelled order' },
    };
  }

  const appliedAt = now();
  const updated: OrderRecord = {
    ...order,
    amount: change.nextAmount,
    currency: change.nextCurrency,
    version: order.version + 1,
    updatedAt: appliedAt,
  };

  await deps.orderRepo.saveOrder(updated);
  await deps.changeRepo.markApplied(req.tenantId, req.changeId, appliedAt);

  const response: ApplyApprovedChangeResponse = {
    orderId: updated.orderId,
    changeId: change.changeId,
    status: updated.status,
    version: updated.version,
    amount: updated.amount,
    currency: updated.currency,
    appliedAt,
    replayed: false,
  };

  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);

  return { ok: true, data: response };
}

// ---------------------------------------------------------------------------
// Handler 层
// ---------------------------------------------------------------------------

export async function applyApprovedChangeHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ApplyApprovedChangeResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  return applyApprovedChangeService(validated.data, deps);
}

export function createApplyApprovedChangeHandler(deps: HandlerDeps) {
  return (input: unknown): Promise<HandlerResult<ApplyApprovedChangeResponse>> =>
    applyApprovedChangeHandler(input, deps);
}

/** 生成默认依赖（内存实现），便于本地运行与测试 */
export function createDefaultDeps(): HandlerDeps {
  return {
    orderRepo: new InMemoryOrderRepo(),
    changeRepo: new InMemoryChangeRepo(),
    idempotencyRepo: new InMemoryIdempotencyRepo(),
    newId: randomUUID,
    now: () => new Date().toISOString(),
  };
}
