import { randomUUID } from 'node:crypto';

/**
 * energy.counter.registerEpoch
 *
 * Registers an energy counter epoch (a monotonic reading window) for a meter.
 * Layered inside this file:
 *   - handler: input validation + orchestration + error codes
 *   - service: business rules (epoch ordering, idempotency)
 *   - repo:    in-memory persistence behind a narrow interface
 */

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'METER_NOT_FOUND'
  | 'EPOCH_OUT_OF_ORDER'
  | 'DUPLICATE_EPOCH'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface RegisterEpochRequest {
  meterId: string;
  epochStart: string; // ISO-8601 instant
  epochEnd: string; // ISO-8601 instant
  readingWh: number; // non-negative integer watt-hours
  idempotencyKey: string;
}

export interface RegisterEpochResponse {
  epochId: string;
  meterId: string;
  epochStart: string;
  epochEnd: string;
  readingWh: number;
  createdAt: string;
  idempotentReplay: boolean;
}

export interface EpochRecord {
  epochId: string;
  meterId: string;
  epochStart: string;
  epochEnd: string;
  readingWh: number;
  createdAt: string;
  idempotencyKey: string;
}

export interface EpochRepo {
  meterExists(meterId: string): Promise<boolean>;
  findByIdempotencyKey(meterId: string, idempotencyKey: string): Promise<EpochRecord | null>;
  findLatestByMeter(meterId: string): Promise<EpochRecord | null>;
  insert(record: EpochRecord): Promise<void>;
}

export class InMemoryEpochRepo implements EpochRepo {
  private readonly meters = new Set<string>();
  private readonly byIdemKey = new Map<string, EpochRecord>();
  private readonly byMeter = new Map<string, EpochRecord[]>();

  constructor(seedMeters: readonly string[] = []) {
    for (const m of seedMeters) this.meters.add(m);
  }

  async meterExists(meterId: string): Promise<boolean> {
    return this.meters.has(meterId);
  }

  async findByIdempotencyKey(
    meterId: string,
    idempotencyKey: string,
  ): Promise<EpochRecord | null> {
    return this.byIdemKey.get(`${meterId}::${idempotencyKey}`) ?? null;
  }

  async findLatestByMeter(meterId: string): Promise<EpochRecord | null> {
    const list = this.byMeter.get(meterId);
    if (!list || list.length === 0) return null;
    return list[list.length - 1] ?? null;
  }

  async insert(record: EpochRecord): Promise<void> {
    this.byIdemKey.set(`${record.meterId}::${record.idempotencyKey}`, record);
    const list = this.byMeter.get(record.meterId) ?? [];
    list.push(record);
    this.byMeter.set(record.meterId, list);
  }
}

const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function parseInstant(v: string): number | null {
  if (!ISO_INSTANT_RE.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

function invalid(message: string, details?: Record<string, unknown>): Result<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

function validate(input: unknown): Result<RegisterEpochRequest> {
  if (typeof input !== 'object' || input === null) {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.meterId)) {
    return invalid('meterId is required and must be a non-empty string', { field: 'meterId' });
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return invalid('idempotencyKey is required and must be a non-empty string', {
      field: 'idempotencyKey',
    });
  }
  if (!isNonEmptyString(raw.epochStart)) {
    return invalid('epochStart is required and must be an ISO-8601 instant', {
      field: 'epochStart',
    });
  }
  if (!isNonEmptyString(raw.epochEnd)) {
    return invalid('epochEnd is required and must be an ISO-8601 instant', { field: 'epochEnd' });
  }
  const startMs = parseInstant(raw.epochStart);
  if (startMs === null) {
    return invalid('epochStart is not a valid ISO-8601 instant', { field: 'epochStart' });
  }
  const endMs = parseInstant(raw.epochEnd);
  if (endMs === null) {
    return invalid('epochEnd is not a valid ISO-8601 instant', { field: 'epochEnd' });
  }
  if (endMs <= startMs) {
    return invalid('epochEnd must be strictly after epochStart', {
      field: 'epochEnd',
      epochStart: raw.epochStart,
      epochEnd: raw.epochEnd,
    });
  }
  if (typeof raw.readingWh !== 'number' || !Number.isFinite(raw.readingWh)) {
    return invalid('readingWh is required and must be a finite number', { field: 'readingWh' });
  }
  if (!Number.isInteger(raw.readingWh) || raw.readingWh < 0) {
    return invalid('readingWh must be a non-negative integer', { field: 'readingWh' });
  }

  return {
    ok: true,
    value: {
      meterId: raw.meterId,
      epochStart: raw.epochStart,
      epochEnd: raw.epochEnd,
      readingWh: raw.readingWh,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

export interface RegisterEpochDeps {
  repo: EpochRepo;
  now?: () => Date;
  newId?: () => string;
}

export class RegisterEpochService {
  private readonly repo: EpochRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: RegisterEpochDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async execute(req: RegisterEpochRequest): Promise<Result<RegisterEpochResponse>> {
    const existing = await this.repo.findByIdempotencyKey(req.meterId, req.idempotencyKey);
    if (existing) {
      return {
        ok: true,
        value: {
          epochId: existing.epochId,
          meterId: existing.meterId,
          epochStart: existing.epochStart,
          epochEnd: existing.epochEnd,
          readingWh: existing.readingWh,
          createdAt: existing.createdAt,
          idempotentReplay: true,
        },
      };
    }

    const meterOk = await this.repo.meterExists(req.meterId);
    if (!meterOk) {
      return {
        ok: false,
        error: { code: 'METER_NOT_FOUND', message: `meter ${req.meterId} not found` },
      };
    }

    const latest = await this.repo.findLatestByMeter(req.meterId);
    if (latest) {
      const latestEndMs = parseInstant(latest.epochEnd);
      const startMs = parseInstant(req.epochStart);
      if (latestEndMs !== null && startMs !== null && startMs < latestEndMs) {
        return {
          ok: false,
          error: {
            code: 'EPOCH_OUT_OF_ORDER',
            message: 'epochStart overlaps a previously registered epoch',
            details: { latestEpochEnd: latest.epochEnd, epochStart: req.epochStart },
          },
        };
      }
    }

    const record: EpochRecord = {
      epochId: this.newId(),
      meterId: req.meterId,
      epochStart: req.epochStart,
      epochEnd: req.epochEnd,
      readingWh: req.readingWh,
      createdAt: this.now().toISOString(),
      idempotencyKey: req.idempotencyKey,
    };

    await this.repo.insert(record);

    return {
      ok: true,
      value: {
        epochId: record.epochId,
        meterId: record.meterId,
        epochStart: record.epochStart,
        epochEnd: record.epochEnd,
        readingWh: record.readingWh,
        createdAt: record.createdAt,
        idempotentReplay: false,
      },
    };
  }
}

export interface RegisterEpochHandlerOptions {
  repo?: EpochRepo;
  now?: () => Date;
  newId?: () => string;
}

export class RegisterEpochHandler {
  private readonly service: RegisterEpochService;

  constructor(options: RegisterEpochHandlerOptions = {}) {
    this.service = new RegisterEpochService({
      repo: options.repo ?? new InMemoryEpochRepo(),
      now: options.now,
      newId: options.newId,
    });
  }

  async handle(input: unknown): Promise<Result<RegisterEpochResponse>> {
    const validated = validate(input);
    if (!validated.ok) return validated;
    try {
      return await this.service.execute(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL', message } };
    }
  }
}

export function createRegisterEpochHandler(
  options: RegisterEpochHandlerOptions = {},
): RegisterEpochHandler {
  return new RegisterEpochHandler(options);
}
