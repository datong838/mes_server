import { createHash } from 'node:crypto';

export type MetricComparisonDirection = 'up' | 'down' | 'flat';

export interface RecordMetricComparisonInput {
  tenantId: string;
  improvementId: string;
  metricKey: string;
  baselineValue: number;
  currentValue: number;
  unit?: string;
  recordedAt?: string;
  idempotencyKey: string;
  actorId: string;
}

export interface MetricComparisonRecord {
  id: string;
  tenantId: string;
  improvementId: string;
  metricKey: string;
  baselineValue: number;
  currentValue: number;
  delta: number;
  deltaRatio: number | null;
  direction: MetricComparisonDirection;
  unit: string | null;
  recordedAt: string;
  actorId: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface RecordMetricComparisonResponse {
  ok: true;
  record: MetricComparisonRecord;
  idempotentReplay: boolean;
}

export type ImprovementErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_NUMBER'
  | 'INVALID_TIMESTAMP'
  | 'DUPLICATE_IDEMPOTENCY_KEY';

export interface ImprovementError {
  ok: false;
  code: ImprovementErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type RecordMetricComparisonResult =
  | RecordMetricComparisonResponse
  | ImprovementError;

export interface MetricComparisonRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<MetricComparisonRecord | null>;
  insert(record: MetricComparisonRecord): Promise<void>;
}

export class InMemoryMetricComparisonRepo implements MetricComparisonRepo {
  private readonly byKey = new Map<string, MetricComparisonRecord>();

  private static key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<MetricComparisonRecord | null> {
    return this.byKey.get(InMemoryMetricComparisonRepo.key(tenantId, idempotencyKey)) ?? null;
  }

  async insert(record: MetricComparisonRecord): Promise<void> {
    const k = InMemoryMetricComparisonRepo.key(record.tenantId, record.idempotencyKey);
    if (this.byKey.has(k)) {
      throw new Error('DUPLICATE_IDEMPOTENCY_KEY');
    }
    this.byKey.set(k, record);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function fail(
  code: ImprovementErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ImprovementError {
  return details ? { ok: false, code, message, details } : { ok: false, code, message };
}

function computeDirection(delta: number): MetricComparisonDirection {
  if (delta > 0) return 'up';
  if (delta < 0) return 'down';
  return 'flat';
}

function buildRecordId(tenantId: string, idempotencyKey: string): string {
  const hash = createHash('sha256')
    .update(`${tenantId}:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 24);
  return `imc_${hash}`;
}

function validateInput(raw: unknown): RecordMetricComparisonInput | ImprovementError {
  if (typeof raw !== 'object' || raw === null) {
    return fail('INVALID_ARGUMENT', 'input must be an object');
  }
  const input = raw as Record<string, unknown>;

  const requiredStrings: Array<keyof RecordMetricComparisonInput> = [
    'tenantId',
    'improvementId',
    'metricKey',
    'idempotencyKey',
    'actorId',
  ];
  for (const field of requiredStrings) {
    if (!isNonEmptyString(input[field])) {
      return fail('MISSING_FIELD', `field '${field}' is required and must be a non-empty string`, {
        field,
      });
    }
  }

  if (!isFiniteNumber(input.baselineValue)) {
    return fail('INVALID_NUMBER', "field 'baselineValue' must be a finite number", {
      field: 'baselineValue',
    });
  }
  if (!isFiniteNumber(input.currentValue)) {
    return fail('INVALID_NUMBER', "field 'currentValue' must be a finite number", {
      field: 'currentValue',
    });
  }

  if (input.unit !== undefined && input.unit !== null && typeof input.unit !== 'string') {
    return fail('INVALID_ARGUMENT', "field 'unit' must be a string when provided", {
      field: 'unit',
    });
  }

  let recordedAt: string | undefined;
  if (input.recordedAt !== undefined && input.recordedAt !== null) {
    if (typeof input.recordedAt !== 'string' || Number.isNaN(Date.parse(input.recordedAt))) {
      return fail('INVALID_TIMESTAMP', "field 'recordedAt' must be an ISO timestamp string", {
        field: 'recordedAt',
      });
    }
    recordedAt = new Date(input.recordedAt).toISOString();
  }

  const unit = typeof input.unit === 'string' && input.unit.trim().length > 0 ? input.unit.trim() : undefined;

  return {
    tenantId: (input.tenantId as string).trim(),
    improvementId: (input.improvementId as string).trim(),
    metricKey: (input.metricKey as string).trim(),
    baselineValue: input.baselineValue,
    currentValue: input.currentValue,
    unit,
    recordedAt,
    idempotencyKey: (input.idempotencyKey as string).trim(),
    actorId: (input.actorId as string).trim(),
  };
}

export class RecordMetricComparisonService {
  constructor(private readonly repo: MetricComparisonRepo) {}

  async execute(raw: unknown): Promise<RecordMetricComparisonResult> {
    const validated = validateInput(raw);
    if ('ok' in validated) {
      return validated;
    }
    const input = validated;

    const existing = await this.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
    if (existing) {
      return { ok: true, record: existing, idempotentReplay: true };
    }

    const delta = input.currentValue - input.baselineValue;
    const deltaRatio = input.baselineValue === 0 ? null : delta / input.baselineValue;
    const now = new Date().toISOString();

    const record: MetricComparisonRecord = {
      id: buildRecordId(input.tenantId, input.idempotencyKey),
      tenantId: input.tenantId,
      improvementId: input.improvementId,
      metricKey: input.metricKey,
      baselineValue: input.baselineValue,
      currentValue: input.currentValue,
      delta,
      deltaRatio,
      direction: computeDirection(delta),
      unit: input.unit ?? null,
      recordedAt: input.recordedAt ?? now,
      actorId: input.actorId,
      idempotencyKey: input.idempotencyKey,
      createdAt: now,
    };

    try {
      await this.repo.insert(record);
    } catch (err) {
      if (err instanceof Error && err.message === 'DUPLICATE_IDEMPOTENCY_KEY') {
        const raced = await this.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
        if (raced) {
          return { ok: true, record: raced, idempotentReplay: true };
        }
        return fail('DUPLICATE_IDEMPOTENCY_KEY', 'duplicate idempotency key', {
          idempotencyKey: input.idempotencyKey,
        });
      }
      throw err;
    }

    return { ok: true, record, idempotentReplay: false };
  }
}

export function createRecordMetricComparisonHandler(
  repo: MetricComparisonRepo = new InMemoryMetricComparisonRepo(),
): (raw: unknown) => Promise<RecordMetricComparisonResult> {
  const service = new RecordMetricComparisonService(repo);
  return (raw: unknown) => service.execute(raw);
}

export const recordMetricComparisonHandler = createRecordMetricComparisonHandler();
