import { randomUUID } from 'node:crypto';

export type MaterializeDraftRequest = {
  draftId: string;
  orderNo: string;
  customerId: string;
  items: Array<{ sku: string; quantity: number; unitPrice: number }>;
  idempotencyKey: string;
};

export type MaterializeDraftResponse = {
  orderId: string;
  orderNo: string;
  status: 'materialized';
  totalAmount: number;
  idempotencyKey: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_ALREADY_MATERIALIZED'
  | 'IDEMPOTENCY_CONFLICT';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export interface DraftRecord {
  draftId: string;
  orderNo: string;
  customerId: string;
  items: Array<{ sku: string; quantity: number; unitPrice: number }>;
  status: 'draft' | 'materialized';
}

export interface OrderRecord {
  orderId: string;
  orderNo: string;
  customerId: string;
  totalAmount: number;
  status: 'materialized';
  idempotencyKey: string;
}

export interface OrderRepo {
  getDraft(draftId: string): Promise<DraftRecord | null>;
  findOrderByIdempotencyKey(key: string): Promise<OrderRecord | null>;
  createOrder(record: OrderRecord): Promise<OrderRecord>;
  markDraftMaterialized(draftId: string): Promise<void>;
}

export class InMemoryOrderRepo implements OrderRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly orders = new Map<string, OrderRecord>();
  private readonly byIdempotency = new Map<string, string>();

  seedDraft(draft: DraftRecord): void {
    this.drafts.set(draft.draftId, { ...draft, items: draft.items.map((i) => ({ ...i })) });
  }

  async getDraft(draftId: string): Promise<DraftRecord | null> {
    const found = this.drafts.get(draftId);
    return found ? { ...found, items: found.items.map((i) => ({ ...i })) } : null;
  }

  async findOrderByIdempotencyKey(key: string): Promise<OrderRecord | null> {
    const orderId = this.byIdempotency.get(key);
    if (!orderId) return null;
    const order = this.orders.get(orderId);
    return order ? { ...order } : null;
  }

  async createOrder(record: OrderRecord): Promise<OrderRecord> {
    this.orders.set(record.orderId, { ...record });
    this.byIdempotency.set(record.idempotencyKey, record.orderId);
    return { ...record };
  }

  async markDraftMaterialized(draftId: string): Promise<void> {
    const draft = this.drafts.get(draftId);
    if (draft) {
      this.drafts.set(draftId, { ...draft, status: 'materialized' });
    }
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<MaterializeDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(raw.orderNo)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'orderNo is required' };
  }
  if (!isNonEmptyString(raw.customerId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'customerId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'items must be a non-empty array' };
  }
  const items: MaterializeDraftRequest['items'] = [];
  for (const entry of raw.items) {
    if (typeof entry !== 'object' || entry === null) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'each item must be an object' };
    }
    const item = entry as Record<string, unknown>;
    if (!isNonEmptyString(item.sku)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'item.sku is required' };
    }
    if (typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'item.quantity must be a positive number' };
    }
    if (typeof item.unitPrice !== 'number' || !Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'item.unitPrice must be a non-negative number' };
    }
    items.push({ sku: item.sku, quantity: item.quantity, unitPrice: item.unitPrice });
  }
  return {
    ok: true,
    value: {
      draftId: raw.draftId,
      orderNo: raw.orderNo,
      customerId: raw.customerId,
      items,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

function computeTotal(items: MaterializeDraftRequest['items']): number {
  const total = items.reduce((acc, item) => acc + item.quantity * item.unitPrice, 0);
  return Math.round(total * 100) / 100;
}

export class MaterializeDraftService {
  constructor(private readonly repo: OrderRepo) {}

  async materialize(input: unknown): Promise<HandlerResult<MaterializeDraftResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) return validated;
    const req = validated.value;

    const existing = await this.repo.findOrderByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.orderNo !== req.orderNo) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different order',
        };
      }
      return {
        ok: true,
        value: {
          orderId: existing.orderId,
          orderNo: existing.orderNo,
          status: 'materialized',
          totalAmount: existing.totalAmount,
          idempotencyKey: existing.idempotencyKey,
        },
      };
    }

    const draft = await this.repo.getDraft(req.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: 'draft not found' };
    }
    if (draft.status === 'materialized') {
      return {
        ok: false,
        code: 'DRAFT_ALREADY_MATERIALIZED',
        message: 'draft already materialized',
      };
    }

    const totalAmount = computeTotal(req.items);
    const order: OrderRecord = {
      orderId: randomUUID(),
      orderNo: req.orderNo,
      customerId: req.customerId,
      totalAmount,
      status: 'materialized',
      idempotencyKey: req.idempotencyKey,
    };
    const created = await this.repo.createOrder(order);
    await this.repo.markDraftMaterialized(req.draftId);

    return {
      ok: true,
      value: {
        orderId: created.orderId,
        orderNo: created.orderNo,
        status: 'materialized',
        totalAmount: created.totalAmount,
        idempotencyKey: created.idempotencyKey,
      },
    };
  }
}

export function createMaterializeDraftHandler(repo: OrderRepo = new InMemoryOrderRepo()) {
  const service = new MaterializeDraftService(repo);
  return async function handler(input: unknown): Promise<HandlerResult<MaterializeDraftResponse>> {
    return service.materialize(input);
  };
}

export const orderMaterializeDraftHandler = createMaterializeDraftHandler();
