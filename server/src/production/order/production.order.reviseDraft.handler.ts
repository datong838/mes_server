import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  orderId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    productCode?: string;
    quantity?: number;
    dueDate?: string;
    remark?: string;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  orderId: string;
  version: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; value: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface OrderRecord {
  orderId: string;
  version: number;
  productCode: string;
  quantity: number;
  dueDate: string;
  remark: string;
  status: 'DRAFT' | 'RELEASED' | 'CLOSED';
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface OrderRepo {
  findById(orderId: string): Promise<OrderRecord | undefined>;
  update(record: OrderRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | undefined>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface HandlerDeps {
  orderRepo: OrderRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  newId?: () => string;
}

const ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const PRODUCT_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult | ReviseDraftRequest {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' } };
  }
  const { orderId, idempotencyKey, expectedVersion, patch } = input;
  if (typeof orderId !== 'string' || !ORDER_ID_PATTERN.test(orderId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'orderId is invalid' } };
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' } };
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' } };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }
  const normalizedPatch: ReviseDraftRequest['patch'] = {};
  if (patch.productCode !== undefined) {
    if (typeof patch.productCode !== 'string' || !PRODUCT_CODE_PATTERN.test(patch.productCode)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.productCode is invalid' } };
    }
    normalizedPatch.productCode = patch.productCode;
  }
  if (patch.quantity !== undefined) {
    if (typeof patch.quantity !== 'number' || !Number.isInteger(patch.quantity) || patch.quantity < 1) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.quantity must be a positive integer' } };
    }
    normalizedPatch.quantity = patch.quantity;
  }
  if (patch.dueDate !== undefined) {
    if (typeof patch.dueDate !== 'string' || !DATE_PATTERN.test(patch.dueDate)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.dueDate must be YYYY-MM-DD' } };
    }
    normalizedPatch.dueDate = patch.dueDate;
  }
  if (patch.remark !== undefined) {
    if (typeof patch.remark !== 'string' || patch.remark.length > 512) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.remark is invalid' } };
    }
    normalizedPatch.remark = patch.remark;
  }
  if (Object.keys(normalizedPatch).length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' } };
  }
  return { orderId, idempotencyKey, expectedVersion, patch: normalizedPatch };
}

function fingerprint(req: ReviseDraftRequest): string {
  const keys = Object.keys(req.patch).sort();
  const patchPart = keys.map((k) => `${k}=${String(req.patch[k as keyof ReviseDraftRequest['patch']])}`).join('&');
  return `${req.orderId}|${req.expectedVersion}|${patchPart}`;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if ('ok' in validated) {
      return validated;
    }
    const req = validated;
    const fp = fingerprint(req);

    const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== fp) {
        return {
          ok: false,
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'idempotencyKey reused with different payload' },
        };
      }
      return { ok: true, value: { ...existing.response, resultKind: 'replayed' } };
    }

    const order = await deps.orderRepo.findById(req.orderId);
    if (!order) {
      return { ok: false, error: { code: 'ORDER_NOT_FOUND', message: 'order not found' } };
    }
    if (order.status !== 'DRAFT') {
      return { ok: false, error: { code: 'VERSION_CONFLICT', message: 'order is not in DRAFT status' } };
    }
    if (order.version !== req.expectedVersion) {
      return { ok: false, error: { code: 'VERSION_CONFLICT', message: 'expectedVersion does not match current version' } };
    }

    const updated: OrderRecord = {
      ...order,
      productCode: req.patch.productCode ?? order.productCode,
      quantity: req.patch.quantity ?? order.quantity,
      dueDate: req.patch.dueDate ?? order.dueDate,
      remark: req.patch.remark ?? order.remark,
      version: order.version + 1,
    };
    await deps.orderRepo.update(updated);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      orderId: updated.orderId,
      version: updated.version,
    };
    await deps.idempotencyRepo.save({
      idempotencyKey: req.idempotencyKey,
      requestFingerprint: fp,
      response,
    });
    void now();
    return { ok: true, value: response };
  };
}

export function createInMemoryRepos(seed: OrderRecord[] = []): {
  orderRepo: OrderRepo;
  idempotencyRepo: IdempotencyRepo;
} {
  const orders = new Map<string, OrderRecord>();
  for (const o of seed) {
    orders.set(o.orderId, { ...o });
  }
  const idem = new Map<string, IdempotencyRecord>();
  return {
    orderRepo: {
      async findById(orderId: string): Promise<OrderRecord | undefined> {
        const found = orders.get(orderId);
        return found ? { ...found } : undefined;
      },
      async update(record: OrderRecord): Promise<void> {
        orders.set(record.orderId, { ...record });
      },
    },
    idempotencyRepo: {
      async find(key: string): Promise<IdempotencyRecord | undefined> {
        const found = idem.get(key);
        return found ? { ...found, response: { ...found.response } } : undefined;
      },
      async save(record: IdempotencyRecord): Promise<void> {
        idem.set(record.idempotencyKey, { ...record, response: { ...record.response } });
      },
    },
  };
}
