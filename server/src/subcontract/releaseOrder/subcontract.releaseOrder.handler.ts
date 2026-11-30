import { randomUUID } from 'node:crypto';

export type ReleaseOrderStatus = 'RELEASED' | 'CANCELLED';

export interface ReleaseOrderRecord {
  readonly id: string;
  readonly subcontractId: string;
  readonly orderNo: string;
  readonly quantity: number;
  readonly status: ReleaseOrderStatus;
  readonly idempotencyKey: string;
  readonly releasedAt: string;
  readonly createdAt: string;
}

export interface ReleaseOrderRequest {
  readonly subcontractId: string;
  readonly orderNo: string;
  readonly quantity: number;
  readonly idempotencyKey: string;
}

export interface ReleaseOrderResponse {
  readonly id: string;
  readonly subcontractId: string;
  readonly orderNo: string;
  readonly quantity: number;
  readonly status: ReleaseOrderStatus;
  readonly releasedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SUBCONTRACT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface SubcontractRepo {
  exists(subcontractId: string): Promise<boolean>;
}

export interface ReleaseOrderRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReleaseOrderRecord | null>;
  insert(record: ReleaseOrderRecord): Promise<ReleaseOrderRecord>;
}

export interface ReleaseOrderDeps {
  readonly subcontractRepo: SubcontractRepo;
  readonly releaseOrderRepo: ReleaseOrderRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const ORDER_NO_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SUBCONTRACT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

export function validateReleaseOrderRequest(input: unknown): HandlerResult<ReleaseOrderRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be a JSON object' },
    };
  }
  const raw = input as Record<string, unknown>;

  const subcontractId = raw['subcontractId'];
  if (typeof subcontractId !== 'string' || !SUBCONTRACT_ID_PATTERN.test(subcontractId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'subcontractId must be a non-empty string matching [A-Za-z0-9._:-]{1,64}',
        details: { field: 'subcontractId' },
      },
    };
  }

  const orderNo = raw['orderNo'];
  if (typeof orderNo !== 'string' || !ORDER_NO_PATTERN.test(orderNo)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'orderNo must be a non-empty string matching [A-Za-z0-9._-]{1,64}',
        details: { field: 'orderNo' },
      },
    };
  }

  const quantity = raw['quantity'];
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'quantity must be a finite number greater than 0',
        details: { field: 'quantity' },
      },
    };
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a string matching [A-Za-z0-9._:-]{8,128}',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  return {
    ok: true,
    value: { subcontractId, orderNo, quantity, idempotencyKey },
  };
}

export class ReleaseOrderService {
  private readonly subcontractRepo: SubcontractRepo;
  private readonly releaseOrderRepo: ReleaseOrderRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ReleaseOrderDeps) {
    this.subcontractRepo = deps.subcontractRepo;
    this.releaseOrderRepo = deps.releaseOrderRepo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async releaseOrder(req: ReleaseOrderRequest): Promise<HandlerResult<ReleaseOrderResponse>> {
    const existing = await this.releaseOrderRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing !== null) {
      if (
        existing.subcontractId !== req.subcontractId ||
        existing.orderNo !== req.orderNo ||
        existing.quantity !== req.quantity
      ) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return {
        ok: true,
        value: {
          id: existing.id,
          subcontractId: existing.subcontractId,
          orderNo: existing.orderNo,
          quantity: existing.quantity,
          status: existing.status,
          releasedAt: existing.releasedAt,
          idempotentReplay: true,
        },
      };
    }

    const exists = await this.subcontractRepo.exists(req.subcontractId);
    if (!exists) {
      return {
        ok: false,
        error: {
          code: 'SUBCONTRACT_NOT_FOUND',
          message: 'subcontract not found',
          details: { subcontractId: req.subcontractId },
        },
      };
    }

    const releasedAt = this.now().toISOString();
    const record: ReleaseOrderRecord = {
      id: this.newId(),
      subcontractId: req.subcontractId,
      orderNo: req.orderNo,
      quantity: req.quantity,
      status: 'RELEASED',
      idempotencyKey: req.idempotencyKey,
      releasedAt,
      createdAt: releasedAt,
    };

    const inserted = await this.releaseOrderRepo.insert(record);
    return {
      ok: true,
      value: {
        id: inserted.id,
        subcontractId: inserted.subcontractId,
        orderNo: inserted.orderNo,
        quantity: inserted.quantity,
        status: inserted.status,
        releasedAt: inserted.releasedAt,
        idempotentReplay: false,
      },
    };
  }
}

export interface HandlerContext {
  readonly deps: ReleaseOrderDeps;
}

export async function handleReleaseOrder(
  ctx: HandlerContext,
  rawInput: unknown,
): Promise<HandlerResult<ReleaseOrderResponse>> {
  const validated = validateReleaseOrderRequest(rawInput);
  if (!validated.ok) {
    return validated;
  }
  try {
    const service = new ReleaseOrderService(ctx.deps);
    return await service.releaseOrder(validated.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}
