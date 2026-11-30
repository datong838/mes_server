import { randomUUID } from 'node:crypto';

/**
 * demand.convertToOrder
 *
 * 将一条需求（demand）转换为销售订单（order）。
 * 分层：handler（校验+编排） / service（业务） / repo（数据访问）
 * 由于本卡写域仅限本目录，repo 以内存实现注入，便于测试与后续替换为真实 DDL 访问层。
 */

export type DemandStatus = 'draft' | 'approved' | 'converted' | 'cancelled';

export interface DemandRecord {
  id: string;
  tenantId: string;
  status: DemandStatus;
  customerId: string;
  items: Array<{ skuId: string; quantity: number; unitPrice: number }>;
  orderId: string | null;
}

export interface OrderRecord {
  id: string;
  tenantId: string;
  demandId: string;
  customerId: string;
  items: Array<{ skuId: string; quantity: number; unitPrice: number }>;
  totalAmount: number;
  createdAt: string;
}

export interface ConvertToOrderRequest {
  tenantId: string;
  demandId: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface ConvertToOrderResponse {
  orderId: string;
  demandId: string;
  totalAmount: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DEMAND_NOT_FOUND'
  | 'DEMAND_STATUS_INVALID'
  | 'DEMAND_EMPTY_ITEMS'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: ErrorCode; message: string; details?: Record<string, unknown> } };

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): Result<never> {
  return { ok: false, error: { code, message, ...(details ? { details } : {}) } };
}

/* ------------------------------ repo 层 ------------------------------ */

export interface DemandRepo {
  findById(tenantId: string, demandId: string): Promise<DemandRecord | null>;
  markConverted(tenantId: string, demandId: string, orderId: string): Promise<void>;
}

export interface OrderRepo {
  insert(order: OrderRecord): Promise<void>;
  findByIdempotencyKey(tenantId: string, key: string): Promise<OrderRecord | null>;
  saveIdempotencyKey(tenantId: string, key: string, orderId: string): Promise<void>;
}

export interface Repos {
  demand: DemandRepo;
  order: OrderRepo;
}

/* ------------------------------ service 层 ------------------------------ */

export interface ConvertDeps {
  repos: Repos;
  now: () => Date;
  newId: () => string;
}

export function createDefaultDeps(): ConvertDeps {
  const demands = new Map<string, DemandRecord>();
  const orders = new Map<string, OrderRecord>();
  const idem = new Map<string, string>();

  const demandKey = (tenantId: string, demandId: string): string => `${tenantId}::${demandId}`;
  const idemKey = (tenantId: string, key: string): string => `${tenantId}::${key}`;

  const demandRepo: DemandRepo = {
    async findById(tenantId, demandId) {
      return demands.get(demandKey(tenantId, demandId)) ?? null;
    },
    async markConverted(tenantId, demandId, orderId) {
      const rec = demands.get(demandKey(tenantId, demandId));
      if (!rec) return;
      rec.status = 'converted';
      rec.orderId = orderId;
    },
  };

  const orderRepo: OrderRepo = {
    async insert(order) {
      orders.set(order.id, order);
    },
    async findByIdempotencyKey(tenantId, key) {
      const orderId = idem.get(idemKey(tenantId, key));
      if (!orderId) return null;
      return orders.get(orderId) ?? null;
    },
    async saveIdempotencyKey(tenantId, key, orderId) {
      idem.set(idemKey(tenantId, key), orderId);
    },
  };

  return {
    repos: { demand: demandRepo, order: orderRepo },
    now: () => new Date(),
    newId: () => randomUUID(),
  };
}

export class ConvertToOrderService {
  constructor(private readonly deps: ConvertDeps) {}

  async convert(req: ConvertToOrderRequest): Promise<ConvertToOrderResponse> {
    const { repos, now, newId } = this.deps;

    // 幂等：同一 tenant + idempotencyKey 直接回放
    const existing = await repos.order.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.demandId !== req.demandId) {
        throw new AppError('IDEMPOTENCY_CONFLICT', 'idempotencyKey 已用于其它需求', {
          idempotencyKey: req.idempotencyKey,
          existingDemandId: existing.demandId,
        });
      }
      return {
        orderId: existing.id,
        demandId: existing.demandId,
        totalAmount: existing.totalAmount,
        idempotentReplay: true,
      };
    }

    const demand = await repos.demand.findById(req.tenantId, req.demandId);
    if (!demand) {
      throw new AppError('DEMAND_NOT_FOUND', '需求不存在', { demandId: req.demandId });
    }
    if (demand.status !== 'approved') {
      throw new AppError('DEMAND_STATUS_INVALID', '仅 approved 状态的需求可转订单', {
        demandId: demand.id,
        status: demand.status,
      });
    }
    if (demand.items.length === 0) {
      throw new AppError('DEMAND_EMPTY_ITEMS', '需求无明细，无法转订单', { demandId: demand.id });
    }

    const totalAmount = demand.items.reduce((sum, it) => sum + it.quantity * it.unitPrice, 0);
    const order: OrderRecord = {
      id: newId(),
      tenantId: req.tenantId,
      demandId: demand.id,
      customerId: demand.customerId,
      items: demand.items.map((it) => ({ ...it })),
      totalAmount,
      createdAt: now().toISOString(),
    };

    await repos.order.insert(order);
    await repos.order.saveIdempotencyKey(req.tenantId, req.idempotencyKey, order.id);
    await repos.demand.markConverted(req.tenantId, demand.id, order.id);

    return {
      orderId: order.id,
      demandId: order.demandId,
      totalAmount: order.totalAmount,
      idempotentReplay: false,
    };
  }
}

/* ------------------------------ handler 层 ------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function validateRequest(input: unknown): Result<ConvertToOrderRequest> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', '请求体必须为对象');
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of ['tenantId', 'demandId', 'idempotencyKey', 'operatorId'] as const) {
    if (!isNonEmptyString(raw[field])) missing.push(field);
  }
  if (missing.length > 0) {
    return fail('INVALID_ARGUMENT', '缺少或非法字段', { fields: missing });
  }
  return {
    ok: true,
    value: {
      tenantId: (raw.tenantId as string).trim(),
      demandId: (raw.demandId as string).trim(),
      idempotencyKey: (raw.idempotencyKey as string).trim(),
      operatorId: (raw.operatorId as string).trim(),
    },
  };
}

export interface HandlerContext {
  service: ConvertToOrderService;
}

export function createHandler(deps: ConvertDeps = createDefaultDeps()): HandlerContext {
  return { service: new ConvertToOrderService(deps) };
}

export async function demandConvertToOrder(
  input: unknown,
  ctx: HandlerContext = createHandler(),
): Promise<Result<ConvertToOrderResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) return validated;

  try {
    const value = await ctx.service.convert(validated.value);
    return { ok: true, value };
  } catch (err) {
    if (err instanceof AppError) {
      return fail(err.code, err.message, err.details);
    }
    const message = err instanceof Error ? err.message : '未知错误';
    return fail('INTERNAL_ERROR', message);
  }
}

export default demandConvertToOrder;
