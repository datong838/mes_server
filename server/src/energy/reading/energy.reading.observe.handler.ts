import { randomUUID } from 'node:crypto';

export const EnergyReadingObserveErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  DUPLICATE_CONFLICT: 'DUPLICATE_CONFLICT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type EnergyReadingObserveErrorCode =
  (typeof EnergyReadingObserveErrorCode)[keyof typeof EnergyReadingObserveErrorCode];

export class EnergyReadingObserveError extends Error {
  readonly code: EnergyReadingObserveErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: EnergyReadingObserveErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'EnergyReadingObserveError';
    this.code = code;
    this.details = details;
  }
}

export interface EnergyReadingObserveRequest {
  /** 幂等键：同一 idempotencyKey 重复提交返回首次结果 */
  idempotencyKey: string;
  /** 设备/计量点标识 */
  meterId: string;
  /** 读数（kWh），必须为非负有限数 */
  value: number;
  /** 读数单位，默认 kWh */
  unit?: string;
  /** 采集时间（ISO-8601 字符串） */
  observedAt: string;
  /** 租户标识（RLS 维度） */
  tenantId: string;
}

export interface EnergyReadingRecord {
  readingId: string;
  tenantId: string;
  meterId: string;
  value: number;
  unit: string;
  observedAt: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface EnergyReadingObserveResponse {
  readingId: string;
  tenantId: string;
  meterId: string;
  value: number;
  unit: string;
  observedAt: string;
  /** 是否为幂等重放（true 表示命中已存在记录） */
  replayed: boolean;
}

export interface EnergyReadingRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EnergyReadingRecord | undefined>;
  insert(record: EnergyReadingRecord): Promise<void>;
}

export class InMemoryEnergyReadingRepo implements EnergyReadingRepo {
  private readonly store = new Map<string, EnergyReadingRecord>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EnergyReadingRecord | undefined> {
    return this.store.get(this.key(tenantId, idempotencyKey));
  }

  async insert(record: EnergyReadingRecord): Promise<void> {
    const k = this.key(record.tenantId, record.idempotencyKey);
    if (this.store.has(k)) {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.DUPLICATE_CONFLICT,
        'reading already exists for idempotencyKey',
        { tenantId: record.tenantId, idempotencyKey: record.idempotencyKey },
      );
    }
    this.store.set(k, record);
  }
}

export interface EnergyReadingObserveDeps {
  repo: EnergyReadingRepo;
  now?: () => Date;
  newId?: () => string;
}

const DEFAULT_UNIT = 'kWh';

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    return false;
  }
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function toRecord(
  req: EnergyReadingObserveRequest,
  readingId: string,
  createdAt: string,
): EnergyReadingRecord {
  return {
    readingId,
    tenantId: req.tenantId,
    meterId: req.meterId,
    value: req.value,
    unit: req.unit ?? DEFAULT_UNIT,
    observedAt: req.observedAt,
    idempotencyKey: req.idempotencyKey,
    createdAt,
  };
}

function toResponse(record: EnergyReadingRecord, replayed: boolean): EnergyReadingObserveResponse {
  return {
    readingId: record.readingId,
    tenantId: record.tenantId,
    meterId: record.meterId,
    value: record.value,
    unit: record.unit,
    observedAt: record.observedAt,
    replayed,
  };
}

export class EnergyReadingObserveService {
  private readonly repo: EnergyReadingRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: EnergyReadingObserveDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  validate(input: unknown): EnergyReadingObserveRequest {
    if (input == null || typeof input !== 'object') {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.INVALID_INPUT,
        'input must be an object',
      );
    }
    const raw = input as Record<string, unknown>;

    if (!isNonEmptyString(raw.idempotencyKey)) {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.INVALID_INPUT,
        'idempotencyKey is required',
        { field: 'idempotencyKey' },
      );
    }
    if (!isNonEmptyString(raw.meterId)) {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.INVALID_INPUT,
        'meterId is required',
        { field: 'meterId' },
      );
    }
    if (!isNonEmptyString(raw.tenantId)) {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.INVALID_INPUT,
        'tenantId is required',
        { field: 'tenantId' },
      );
    }
    if (typeof raw.value !== 'number' || !Number.isFinite(raw.value) || raw.value < 0) {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.INVALID_INPUT,
        'value must be a non-negative finite number',
        { field: 'value' },
      );
    }
    if (!isValidIsoDate(raw.observedAt)) {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.INVALID_INPUT,
        'observedAt must be a valid ISO-8601 string',
        { field: 'observedAt' },
      );
    }
    if (raw.unit !== undefined && !isNonEmptyString(raw.unit)) {
      throw new EnergyReadingObserveError(
        EnergyReadingObserveErrorCode.INVALID_INPUT,
        'unit must be a non-empty string when provided',
        { field: 'unit' },
      );
    }

    const request: EnergyReadingObserveRequest = {
      idempotencyKey: raw.idempotencyKey,
      meterId: raw.meterId,
      value: raw.value,
      observedAt: raw.observedAt,
      tenantId: raw.tenantId,
    };
    if (raw.unit !== undefined) {
      request.unit = raw.unit;
    }
    return request;
  }

  async observe(input: unknown): Promise<EnergyReadingObserveResponse> {
    const req = this.validate(input);

    const existing = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing !== undefined) {
      return toResponse(existing, true);
    }

    const createdAt = this.now().toISOString();
    const readingId = this.newId();
    const record = toRecord(req, readingId, createdAt);

    try {
      await this.repo.insert(record);
    } catch (err) {
      if (err instanceof EnergyReadingObserveError && err.code === EnergyReadingObserveErrorCode.DUPLICATE_CONFLICT) {
        const raced = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
        if (raced !== undefined) {
          return toResponse(raced, true);
        }
      }
      throw err;
    }

    return toResponse(record, false);
  }
}

export interface EnergyReadingObserveHandlerResult {
  ok: boolean;
  status: number;
  data?: EnergyReadingObserveResponse;
  error?: { code: EnergyReadingObserveErrorCode; message: string; details?: Record<string, unknown> };
}

export interface EnergyReadingObserveHandler {
  handle(input: unknown): Promise<EnergyReadingObserveHandlerResult>;
}

export function createEnergyReadingObserveHandler(
  deps: EnergyReadingObserveDeps,
): EnergyReadingObserveHandler {
  const service = new EnergyReadingObserveService(deps);

  return {
    async handle(input: unknown): Promise<EnergyReadingObserveHandlerResult> {
      try {
        const data = await service.observe(input);
        return { ok: true, status: data.replayed ? 200 : 201, data };
      } catch (err) {
        if (err instanceof EnergyReadingObserveError) {
          const status =
            err.code === EnergyReadingObserveErrorCode.INVALID_INPUT
              ? 400
              : err.code === EnergyReadingObserveErrorCode.DUPLICATE_CONFLICT
                ? 409
                : 500;
          const error: { code: EnergyReadingObserveErrorCode; message: string; details?: Record<string, unknown> } = {
            code: err.code,
            message: err.message,
          };
          if (err.details !== undefined) {
            error.details = err.details;
          }
          return { ok: false, status, error };
        }
        return {
          ok: false,
          status: 500,
          error: {
            code: EnergyReadingObserveErrorCode.INTERNAL_ERROR,
            message: err instanceof Error ? err.message : 'internal error',
          },
        };
      }
    },
  };
}
