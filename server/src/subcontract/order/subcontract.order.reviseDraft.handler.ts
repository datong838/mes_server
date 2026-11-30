/**
 * subcontract.order.reviseDraft handler
 *
 * Revises a draft subcontract order. Supports idempotent replay via an
 * idempotency key, optimistic concurrency via a draft version, and a
 * no-op short circuit when the requested revision matches the current draft.
 */

export type ResultKind = 'revised' | 'noop';

export interface ReviseDraftRequest {
  /** Idempotency key supplied by the caller. */
  idempotencyKey: string;
  /** Identifier of the draft order to revise. */
  orderId: string;
  /** Version of the draft the caller last observed (optimistic lock). */
  expectedVersion: number;
  /** Fields to patch onto the draft. */
  patch: {
    title?: string;
    supplierId?: string;
    currency?: string;
    totalAmount?: number;
    remark?: string;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  orderId: string;
  version: number;
  order: DraftOrder;
}

export interface DraftOrder {
  orderId: string;
  title: string;
  supplierId: string;
  currency: string;
  totalAmount: number;
  remark: string;
  status: 'draft';
  version: number;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: ReviseDraftResponse;
  createdAt: string;
}

export const ErrorCodes = {
  INVALID_REQUEST: 'INVALID_REQUEST',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class HandlerError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HandlerError';
    this.code = code;
    this.details = details;
  }
}

export interface OrderRepo {
  get(orderId: string): Promise<DraftOrder | undefined>;
  save(order: DraftOrder): Promise<void>;
}

export interface IdempotencyRepo {
  get(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  put(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryOrderRepo implements OrderRepo {
  private readonly store = new Map<string, DraftOrder>();

  async get(orderId: string): Promise<DraftOrder | undefined> {
    const found = this.store.get(orderId);
    return found ? { ...found } : undefined;
  }

  async save(order: DraftOrder): Promise<void> {
    this.store.set(order.orderId, { ...order });
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, IdempotencyRecord>();

  async get(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const found = this.store.get(idempotencyKey);
    return found ? { ...found, response: { ...found.response } } : undefined;
  }

  async put(record: IdempotencyRecord): Promise<void> {
    this.store.set(record.idempotencyKey, { ...record, response: { ...record.response } });
  }
}

export interface ReviseDraftDeps {
  orderRepo: OrderRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  generateReceiptId?: () => string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HandlerError(ErrorCodes.INVALID_REQUEST, `Field "${field}" must be a non-empty string`, {
      field,
    });
  }
  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HandlerError(ErrorCodes.INVALID_REQUEST, `Field "${field}" must be a finite number`, {
      field,
    });
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HandlerError(ErrorCodes.INVALID_REQUEST, `Field "${field}" must be a string`, { field });
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HandlerError(ErrorCodes.INVALID_REQUEST, `Field "${field}" must be a finite number`, {
      field,
    });
  }
  return value;
}

function parseRequest(raw: unknown): ReviseDraftRequest {
  if (!isPlainObject(raw)) {
    throw new HandlerError(ErrorCodes.INVALID_REQUEST, 'Request body must be an object');
  }

  const idempotencyKey = requireString(raw.idempotencyKey, 'idempotencyKey');
  const orderId = requireString(raw.orderId, 'orderId');
  const expectedVersion = requireNumber(raw.expectedVersion, 'expectedVersion');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    throw new HandlerError(
      ErrorCodes.INVALID_REQUEST,
      'Field "expectedVersion" must be a non-negative integer',
      { field: 'expectedVersion' },
    );
  }

  if (!isPlainObject(raw.patch)) {
    throw new HandlerError(ErrorCodes.INVALID_REQUEST, 'Field "patch" must be an object', {
      field: 'patch',
    });
  }

  const patchRaw = raw.patch;
  const patch: ReviseDraftRequest['patch'] = {};

  const title = optionalString(patchRaw.title, 'patch.title');
  if (title !== undefined) {
    if (title.trim().length === 0) {
      throw new HandlerError(ErrorCodes.INVALID_REQUEST, 'Field "patch.title" must not be empty', {
        field: 'patch.title',
      });
    }
    patch.title = title;
  }

  const supplierId = optionalString(patchRaw.supplierId, 'patch.supplierId');
  if (supplierId !== undefined) {
    if (supplierId.trim().length === 0) {
      throw new HandlerError(
        ErrorCodes.INVALID_REQUEST,
        'Field "patch.supplierId" must not be empty',
        { field: 'patch.supplierId' },
      );
    }
    patch.supplierId = supplierId;
  }

  const currency = optionalString(patchRaw.currency, 'patch.currency');
  if (currency !== undefined) {
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new HandlerError(
        ErrorCodes.INVALID_REQUEST,
        'Field "patch.currency" must be a 3-letter uppercase code',
        { field: 'patch.currency' },
      );
    }
    patch.currency = currency;
  }

  const totalAmount = optionalNumber(patchRaw.totalAmount, 'patch.totalAmount');
  if (totalAmount !== undefined) {
    if (totalAmount < 0) {
      throw new HandlerError(
        ErrorCodes.INVALID_REQUEST,
        'Field "patch.totalAmount" must be non-negative',
        { field: 'patch.totalAmount' },
      );
    }
    patch.totalAmount = totalAmount;
  }

  const remark = optionalString(patchRaw.remark, 'patch.remark');
  if (remark !== undefined) {
    patch.remark = remark;
  }

  if (Object.keys(patch).length === 0) {
    throw new HandlerError(ErrorCodes.INVALID_REQUEST, 'Field "patch" must contain at least one field', {
      field: 'patch',
    });
  }

  return { idempotencyKey, orderId, expectedVersion, patch };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`;
}

function hashRequest(req: ReviseDraftRequest): string {
  const canonical = stableStringify({
    orderId: req.orderId,
    expectedVersion: req.expectedVersion,
    patch: req.patch,
  });
  // Simple deterministic FNV-1a based hash; sufficient for idempotency fingerprinting.
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a:${hash.toString(16).padStart(8, '0')}:${canonical.length}`;
}

function defaultReceiptId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `rcpt_${Date.now().toString(36)}_${rand}`;
}

export class ReviseDraftService {
  private readonly orderRepo: OrderRepo;
  private readonly idempotencyRepo: IdempotencyRepo;
  private readonly now: () => Date;
  private readonly generateReceiptId: () => string;

  constructor(deps: ReviseDraftDeps) {
    this.orderRepo = deps.orderRepo;
    this.idempotencyRepo = deps.idempotencyRepo;
    this.now = deps.now ?? (() => new Date());
    this.generateReceiptId = deps.generateReceiptId ?? defaultReceiptId;
  }

  async revise(raw: unknown): Promise<ReviseDraftResponse> {
    const req = parseRequest(raw);
    const requestHash = hashRequest(req);

    const existing = await this.idempotencyRepo.get(req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new HandlerError(
          ErrorCodes.IDEMPOTENCY_CONFLICT,
          'Idempotency key was reused with a different request payload',
          { idempotencyKey: req.idempotencyKey },
        );
      }
      return { ...existing.response, order: { ...existing.response.order } };
    }

    const current = await this.orderRepo.get(req.orderId);
    if (!current) {
      throw new HandlerError(ErrorCodes.ORDER_NOT_FOUND, `Draft order "${req.orderId}" not found`, {
        orderId: req.orderId,
      });
    }

    if (current.version !== req.expectedVersion) {
      throw new HandlerError(
        ErrorCodes.VERSION_CONFLICT,
        `Draft order version mismatch: expected ${req.expectedVersion}, actual ${current.version}`,
        { orderId: req.orderId, expectedVersion: req.expectedVersion, actualVersion: current.version },
      );
    }

    const patch = req.patch;
    const changed =
      (patch.title !== undefined && patch.title !== current.title) ||
      (patch.supplierId !== undefined && patch.supplierId !== current.supplierId) ||
      (patch.currency !== undefined && patch.currency !== current.currency) ||
      (patch.totalAmount !== undefined && patch.totalAmount !== current.totalAmount) ||
      (patch.remark !== undefined && patch.remark !== current.remark);

    const nowIso = this.now().toISOString();
    const resultKind: ResultKind = changed ? 'revised' : 'noop';

    const nextOrder: DraftOrder = changed
      ? {
          ...current,
          title: patch.title ?? current.title,
          supplierId: patch.supplierId ?? current.supplierId,
          currency: patch.currency ?? current.currency,
          totalAmount: patch.totalAmount ?? current.totalAmount,
          remark: patch.remark ?? current.remark,
          version: current.version + 1,
          updatedAt: nowIso,
        }
      : { ...current };

    if (changed) {
      await this.orderRepo.save(nextOrder);
    }

    const response: ReviseDraftResponse = {
      receiptId: this.generateReceiptId(),
      idempotencyKey: req.idempotencyKey,
      resultKind,
      orderId: nextOrder.orderId,
      version: nextOrder.version,
      order: { ...nextOrder },
    };

    await this.idempotencyRepo.put({
      idempotencyKey: req.idempotencyKey,
      requestHash,
      response,
      createdAt: nowIso,
    });

    return { ...response, order: { ...response.order } };
  }
}

export function createReviseDraftHandler(
  deps: ReviseDraftDeps,
): (req: unknown) => Promise<ReviseDraftResponse> {
  const service = new ReviseDraftService(deps);
  return async (req: unknown): Promise<ReviseDraftResponse> => {
    try {
      return await service.revise(req);
    } catch (err) {
      if (err instanceof HandlerError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : 'Unknown error';
      throw new HandlerError(ErrorCodes.INTERNAL_ERROR, message);
    }
  };
}

const defaultDeps: ReviseDraftDeps = {
  orderRepo: new InMemoryOrderRepo(),
  idempotencyRepo: new InMemoryIdempotencyRepo(),
};

export async function handler(req: unknown): Promise<ReviseDraftResponse> {
  return createReviseDraftHandler(defaultDeps)(req);
}

export default handler;
