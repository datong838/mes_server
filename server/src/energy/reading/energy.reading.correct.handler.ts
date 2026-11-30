import { randomUUID } from 'node:crypto';

export type EnergyReadingCorrectRequest = {
  readingId: string;
  correctedValue: number;
  unit: string;
  reason: string;
  operatorId: string;
  idempotencyKey: string;
};

export type EnergyReadingCorrectResponse = {
  correctionId: string;
  readingId: string;
  previousValue: number;
  correctedValue: number;
  unit: string;
  reason: string;
  operatorId: string;
  correctedAt: string;
  idempotentReplay: boolean;
};

export type EnergyReadingRecord = {
  readingId: string;
  value: number;
  unit: string;
  status: 'active' | 'corrected' | 'void';
};

export type CorrectionRecord = {
  correctionId: string;
  readingId: string;
  previousValue: number;
  correctedValue: number;
  unit: string;
  reason: string;
  operatorId: string;
  correctedAt: string;
  idempotencyKey: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'READING_NOT_FOUND'
  | 'READING_NOT_CORRECTABLE'
  | 'IDEMPOTENCY_CONFLICT';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export interface EnergyReadingRepo {
  findReading(readingId: string): Promise<EnergyReadingRecord | null>;
  findCorrectionByIdempotencyKey(idempotencyKey: string): Promise<CorrectionRecord | null>;
  applyCorrection(
    reading: EnergyReadingRecord,
    correction: CorrectionRecord,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: EnergyReadingRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const UNIT_PATTERN = /^[A-Za-z]{1,8}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_REASON_LENGTH = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<EnergyReadingCorrectRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.readingId) || !ID_PATTERN.test(raw.readingId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'readingId is invalid' };
  }
  if (typeof raw.correctedValue !== 'number' || !Number.isFinite(raw.correctedValue)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'correctedValue must be a finite number' };
  }
  if (!isNonEmptyString(raw.unit) || !UNIT_PATTERN.test(raw.unit)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'unit is invalid' };
  }
  if (!isNonEmptyString(raw.reason) || raw.reason.trim().length > MAX_REASON_LENGTH) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason is invalid' };
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is invalid' };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !ID_PATTERN.test(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' };
  }

  return {
    ok: true,
    data: {
      readingId: raw.readingId,
      correctedValue: raw.correctedValue,
      unit: raw.unit,
      reason: raw.reason.trim(),
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

function toResponse(correction: CorrectionRecord, idempotentReplay: boolean): EnergyReadingCorrectResponse {
  return {
    correctionId: correction.correctionId,
    readingId: correction.readingId,
    previousValue: correction.previousValue,
    correctedValue: correction.correctedValue,
    unit: correction.unit,
    reason: correction.reason,
    operatorId: correction.operatorId,
    correctedAt: correction.correctedAt,
    idempotentReplay,
  };
}

export async function correctEnergyReading(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<EnergyReadingCorrectResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  const existing = await deps.repo.findCorrectionByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    if (existing.readingId !== req.readingId || existing.correctedValue !== req.correctedValue) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey already used with different payload',
      };
    }
    return { ok: true, data: toResponse(existing, true) };
  }

  const reading = await deps.repo.findReading(req.readingId);
  if (!reading) {
    return { ok: false, code: 'READING_NOT_FOUND', message: 'reading not found' };
  }
  if (reading.status !== 'active') {
    return {
      ok: false,
      code: 'READING_NOT_CORRECTABLE',
      message: `reading status ${reading.status} is not correctable`,
    };
  }
  if (reading.unit !== req.unit) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'unit does not match reading unit',
    };
  }

  const correction: CorrectionRecord = {
    correctionId: deps.idGenerator.next(),
    readingId: reading.readingId,
    previousValue: reading.value,
    correctedValue: req.correctedValue,
    unit: req.unit,
    reason: req.reason,
    operatorId: req.operatorId,
    correctedAt: deps.clock.now().toISOString(),
    idempotencyKey: req.idempotencyKey,
  };

  await deps.repo.applyCorrection(reading, correction);

  return { ok: true, data: toResponse(correction, false) };
}

export function createDefaultDeps(): HandlerDeps {
  return {
    repo: new InMemoryEnergyReadingRepo(),
    clock: { now: () => new Date() },
    idGenerator: { next: () => randomUUID() },
  };
}

export class InMemoryEnergyReadingRepo implements EnergyReadingRepo {
  private readonly readings = new Map<string, EnergyReadingRecord>();
  private readonly corrections = new Map<string, CorrectionRecord>();

  seedReading(reading: EnergyReadingRecord): void {
    this.readings.set(reading.readingId, { ...reading });
  }

  async findReading(readingId: string): Promise<EnergyReadingRecord | null> {
    const found = this.readings.get(readingId);
    return found ? { ...found } : null;
  }

  async findCorrectionByIdempotencyKey(idempotencyKey: string): Promise<CorrectionRecord | null> {
    const found = this.corrections.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async applyCorrection(reading: EnergyReadingRecord, correction: CorrectionRecord): Promise<void> {
    this.corrections.set(correction.idempotencyKey, { ...correction });
    this.readings.set(reading.readingId, {
      ...reading,
      value: correction.correctedValue,
      status: 'corrected',
    });
  }
}
