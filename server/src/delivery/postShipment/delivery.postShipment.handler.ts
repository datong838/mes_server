import { randomUUID } from 'node:crypto';

export type ShipmentStatus = 'CREATED' | 'DISPATCHED' | 'DELIVERED' | 'CANCELLED';

export interface ShipmentLine {
  sku: string;
  quantity: number;
}

export interface PostShipmentRequest {
  orderId: string;
  carrier: string;
  trackingNo: string;
  lines: ShipmentLine[];
  idempotencyKey: string;
  requestedAt?: string;
}

export interface ShipmentRecord {
  shipmentId: string;
  orderId: string;
  carrier: string;
  trackingNo: string;
  lines: ShipmentLine[];
  status: ShipmentStatus;
  idempotencyKey: string;
  createdAt: string;
}

export interface PostShipmentResponse {
  shipmentId: string;
  orderId: string;
  status: ShipmentStatus;
  trackingNo: string;
  createdAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'DUPLICATE_SHIPMENT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ShipmentRepo {
  findByIdempotencyKey(key: string): Promise<ShipmentRecord | undefined>;
  findByOrderId(orderId: string): Promise<ShipmentRecord | undefined>;
  insert(record: ShipmentRecord): Promise<void>;
}

export class InMemoryShipmentRepo implements ShipmentRepo {
  private readonly byIdempotencyKey = new Map<string, ShipmentRecord>();
  private readonly byOrderId = new Map<string, ShipmentRecord>();

  async findByIdempotencyKey(key: string): Promise<ShipmentRecord | undefined> {
    return this.byIdempotencyKey.get(key);
  }

  async findByOrderId(orderId: string): Promise<ShipmentRecord | undefined> {
    return this.byOrderId.get(orderId);
  }

  async insert(record: ShipmentRecord): Promise<void> {
    if (this.byIdempotencyKey.has(record.idempotencyKey)) {
      throw new Error(`duplicate idempotencyKey: ${record.idempotencyKey}`);
    }
    if (this.byOrderId.has(record.orderId)) {
      throw new Error(`duplicate orderId: ${record.orderId}`);
    }
    this.byIdempotencyKey.set(record.idempotencyKey, record);
    this.byOrderId.set(record.orderId, record);
  }
}

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;

const isPositiveInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0;

function validateRequest(input: unknown): HandlerResult<PostShipmentRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  const missing: string[] = [];
  if (!isNonEmptyString(raw.orderId)) missing.push('orderId');
  if (!isNonEmptyString(raw.carrier)) missing.push('carrier');
  if (!isNonEmptyString(raw.trackingNo)) missing.push('trackingNo');
  if (!isNonEmptyString(raw.idempotencyKey)) missing.push('idempotencyKey');
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) missing.push('lines');

  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'MISSING_FIELD',
        message: `missing or invalid fields: ${missing.join(', ')}`,
        details: { fields: missing },
      },
    };
  }

  const linesRaw = raw.lines as unknown[];
  const lines: ShipmentLine[] = [];
  for (let i = 0; i < linesRaw.length; i += 1) {
    const line = linesRaw[i];
    if (typeof line !== 'object' || line === null) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `lines[${i}] must be an object`,
          details: { index: i },
        },
      };
    }
    const l = line as Record<string, unknown>;
    if (!isNonEmptyString(l.sku)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `lines[${i}].sku must be a non-empty string`,
          details: { index: i, field: 'sku' },
        },
      };
    }
    if (!isPositiveInt(l.quantity)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `lines[${i}].quantity must be a positive integer`,
          details: { index: i, field: 'quantity' },
        },
      };
    }
    lines.push({ sku: l.sku.trim(), quantity: l.quantity });
  }

  let requestedAt: string | undefined;
  if (raw.requestedAt !== undefined) {
    if (!isNonEmptyString(raw.requestedAt) || Number.isNaN(Date.parse(raw.requestedAt))) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'requestedAt must be an ISO-8601 datetime string',
          details: { field: 'requestedAt' },
        },
      };
    }
    requestedAt = raw.requestedAt;
  }

  return {
    ok: true,
    value: {
      orderId: (raw.orderId as string).trim(),
      carrier: (raw.carrier as string).trim(),
      trackingNo: (raw.trackingNo as string).trim(),
      idempotencyKey: (raw.idempotencyKey as string).trim(),
      lines,
      requestedAt,
    },
  };
}

function toResponse(record: ShipmentRecord, replay: boolean): PostShipmentResponse {
  return {
    shipmentId: record.shipmentId,
    orderId: record.orderId,
    status: record.status,
    trackingNo: record.trackingNo,
    createdAt: record.createdAt,
    idempotentReplay: replay,
  };
}

export interface PostShipmentDeps {
  repo: ShipmentRepo;
  now?: () => Date;
  newId?: () => string;
}

export class PostShipmentService {
  private readonly repo: ShipmentRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: PostShipmentDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async execute(req: PostShipmentRequest): Promise<HandlerResult<PostShipmentResponse>> {
    const existingByKey = await this.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existingByKey) {
      return { ok: true, value: toResponse(existingByKey, true) };
    }

    const existingByOrder = await this.repo.findByOrderId(req.orderId);
    if (existingByOrder) {
      return {
        ok: false,
        error: {
          code: 'DUPLICATE_SHIPMENT',
          message: `shipment already exists for order ${req.orderId}`,
          details: { orderId: req.orderId, shipmentId: existingByOrder.shipmentId },
        },
      };
    }

    const record: ShipmentRecord = {
      shipmentId: this.newId(),
      orderId: req.orderId,
      carrier: req.carrier,
      trackingNo: req.trackingNo,
      lines: req.lines.map((l) => ({ ...l })),
      status: 'CREATED',
      idempotencyKey: req.idempotencyKey,
      createdAt: this.now().toISOString(),
    };

    try {
      await this.repo.insert(record);
    } catch (err) {
      const raced = await this.repo.findByIdempotencyKey(req.idempotencyKey);
      if (raced) {
        return { ok: true, value: toResponse(raced, true) };
      }
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'failed to persist shipment',
        },
      };
    }

    return { ok: true, value: toResponse(record, false) };
  }
}

export interface PostShipmentHandler {
  handle(input: unknown): Promise<HandlerResult<PostShipmentResponse>>;
}

export function createPostShipmentHandler(deps: PostShipmentDeps): PostShipmentHandler {
  const service = new PostShipmentService(deps);
  return {
    async handle(input: unknown): Promise<HandlerResult<PostShipmentResponse>> {
      const validated = validateRequest(input);
      if (!validated.ok) {
        return validated;
      }
      return service.execute(validated.value);
    },
  };
}

export const postShipment = createPostShipmentHandler({
  repo: new InMemoryShipmentRepo(),
});
