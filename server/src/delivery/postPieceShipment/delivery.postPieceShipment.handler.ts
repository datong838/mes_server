import { randomUUID } from 'node:crypto';

export type PieceShipmentStatus = 'posted' | 'duplicate';

export interface PieceShipmentLine {
  pieceId: string;
  quantity: number;
  weightKg?: number;
}

export interface PostPieceShipmentRequest {
  shipmentId: string;
  orderId: string;
  carrierCode: string;
  idempotencyKey: string;
  lines: PieceShipmentLine[];
  postedAt?: string;
}

export interface PostPieceShipmentResponse {
  shipmentId: string;
  orderId: string;
  carrierCode: string;
  status: PieceShipmentStatus;
  totalQuantity: number;
  totalWeightKg: number;
  postedAt: string;
  idempotencyKey: string;
}

export type DeliveryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_LINE'
  | 'EMPTY_LINES'
  | 'CONFLICT_IDEMPOTENCY';

export interface DeliveryError {
  code: DeliveryErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: DeliveryError };

export interface PieceShipmentRecord {
  shipmentId: string;
  orderId: string;
  carrierCode: string;
  idempotencyKey: string;
  totalQuantity: number;
  totalWeightKg: number;
  postedAt: string;
}

export interface PieceShipmentRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<PieceShipmentRecord | null>;
  insert(record: PieceShipmentRecord): Promise<void>;
}

export class InMemoryPieceShipmentRepo implements PieceShipmentRepo {
  private readonly byIdempotencyKey = new Map<string, PieceShipmentRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<PieceShipmentRecord | null> {
    return this.byIdempotencyKey.get(idempotencyKey) ?? null;
  }

  async insert(record: PieceShipmentRecord): Promise<void> {
    if (this.byIdempotencyKey.has(record.idempotencyKey)) {
      throw new Error(`duplicate idempotencyKey: ${record.idempotencyKey}`);
    }
    this.byIdempotencyKey.set(record.idempotencyKey, record);
  }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validateRequest(input: unknown): HandlerResult<PostPieceShipmentRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be a JSON object' },
    };
  }

  const raw = input as Record<string, unknown>;

  for (const field of ['shipmentId', 'orderId', 'carrierCode', 'idempotencyKey'] as const) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: {
          code: 'MISSING_FIELD',
          message: `field "${field}" is required and must be a non-empty string`,
          details: { field },
        },
      };
    }
  }

  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    return {
      ok: false,
      error: { code: 'EMPTY_LINES', message: 'lines must be a non-empty array' },
    };
  }

  const lines: PieceShipmentLine[] = [];
  for (let i = 0; i < raw.lines.length; i += 1) {
    const line = raw.lines[i] as unknown;
    if (typeof line !== 'object' || line === null || Array.isArray(line)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_LINE',
          message: `lines[${i}] must be an object`,
          details: { index: i },
        },
      };
    }
    const l = line as Record<string, unknown>;
    if (!isNonEmptyString(l.pieceId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_LINE',
          message: `lines[${i}].pieceId must be a non-empty string`,
          details: { index: i, field: 'pieceId' },
        },
      };
    }
    if (!isPositiveFiniteNumber(l.quantity)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_LINE',
          message: `lines[${i}].quantity must be a positive number`,
          details: { index: i, field: 'quantity' },
        },
      };
    }
    if (l.weightKg !== undefined && !isPositiveFiniteNumber(l.weightKg)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_LINE',
          message: `lines[${i}].weightKg must be a positive number when provided`,
          details: { index: i, field: 'weightKg' },
        },
      };
    }
    const parsed: PieceShipmentLine = { pieceId: l.pieceId, quantity: l.quantity };
    if (l.weightKg !== undefined) {
      parsed.weightKg = l.weightKg;
    }
    lines.push(parsed);
  }

  let postedAt: string | undefined;
  if (raw.postedAt !== undefined) {
    if (typeof raw.postedAt !== 'string' || !ISO_DATE_RE.test(raw.postedAt)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'postedAt must be an ISO-8601 UTC timestamp',
          details: { field: 'postedAt' },
        },
      };
    }
    postedAt = raw.postedAt;
  }

  const request: PostPieceShipmentRequest = {
    shipmentId: raw.shipmentId as string,
    orderId: raw.orderId as string,
    carrierCode: raw.carrierCode as string,
    idempotencyKey: raw.idempotencyKey as string,
    lines,
  };
  if (postedAt !== undefined) {
    request.postedAt = postedAt;
  }
  return { ok: true, value: request };
}

function toResponse(record: PieceShipmentRecord, status: PieceShipmentStatus): PostPieceShipmentResponse {
  return {
    shipmentId: record.shipmentId,
    orderId: record.orderId,
    carrierCode: record.carrierCode,
    status,
    totalQuantity: record.totalQuantity,
    totalWeightKg: record.totalWeightKg,
    postedAt: record.postedAt,
    idempotencyKey: record.idempotencyKey,
  };
}

export class PostPieceShipmentService {
  constructor(private readonly repo: PieceShipmentRepo) {}

  async execute(input: unknown): Promise<HandlerResult<PostPieceShipmentResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const existing = await this.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing !== null) {
      if (existing.shipmentId !== req.shipmentId || existing.orderId !== req.orderId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT_IDEMPOTENCY',
            message: 'idempotencyKey already used for a different shipment payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: toResponse(existing, 'duplicate') };
    }

    let totalQuantity = 0;
    let totalWeightKg = 0;
    for (const line of req.lines) {
      totalQuantity += line.quantity;
      totalWeightKg += line.weightKg ?? 0;
    }

    const record: PieceShipmentRecord = {
      shipmentId: req.shipmentId,
      orderId: req.orderId,
      carrierCode: req.carrierCode,
      idempotencyKey: req.idempotencyKey,
      totalQuantity,
      totalWeightKg,
      postedAt: req.postedAt ?? new Date().toISOString(),
    };

    await this.repo.insert(record);
    return { ok: true, value: toResponse(record, 'posted') };
  }
}

export interface HandlerContext {
  repo?: PieceShipmentRepo;
  requestId?: string;
}

export interface HandlerOutput {
  status: number;
  body: PostPieceShipmentResponse | { error: DeliveryError; requestId: string };
}

const STATUS_BY_CODE: Record<DeliveryErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  MISSING_FIELD: 400,
  INVALID_LINE: 400,
  EMPTY_LINES: 400,
  CONFLICT_IDEMPOTENCY: 409,
};

export async function postPieceShipmentHandler(
  input: unknown,
  ctx: HandlerContext = {},
): Promise<HandlerOutput> {
  const requestId = ctx.requestId ?? randomUUID();
  const repo = ctx.repo ?? new InMemoryPieceShipmentRepo();
  const service = new PostPieceShipmentService(repo);
  const result = await service.execute(input);
  if (!result.ok) {
    return {
      status: STATUS_BY_CODE[result.error.code],
      body: { error: result.error, requestId },
    };
  }
  return { status: 200, body: result.value };
}
