import { randomUUID } from 'node:crypto';

export type WithdrawStatus = 'withdrawn';

export interface EnergyReadingWithdrawRequest {
  readingId: string;
  operatorId: string;
  reason: string;
  idempotencyKey: string;
}

export interface EnergyReadingWithdrawResponse {
  readingId: string;
  status: WithdrawStatus;
  withdrawnAt: string;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'READING_NOT_FOUND'
  | 'ALREADY_WITHDRAWN'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ReadingRecord {
  readingId: string;
  status: 'active' | 'withdrawn';
  withdrawnAt: string | null;
}

export interface WithdrawRecord {
  readingId: string;
  operatorId: string;
  reason: string;
  idempotencyKey: string;
  withdrawnAt: string;
}

export interface ReadingRepo {
  findById(readingId: string): Promise<ReadingRecord | null>;
  markWithdrawn(readingId: string, withdrawnAt: string): Promise<void>;
}

export interface WithdrawRepo {
  findByIdempotencyKey(key: string): Promise<WithdrawRecord | null>;
  insert(record: WithdrawRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  readingRepo: ReadingRepo;
  withdrawRepo: WithdrawRepo;
  clock?: Clock;
}

const READING_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_REASON_LEN = 512;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(input: unknown): HandlerResult<EnergyReadingWithdrawRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.readingId) || !READING_ID_RE.test(raw.readingId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'readingId is invalid' } };
  }
  if (!isNonEmptyString(raw.operatorId) || !OPERATOR_ID_RE.test(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid' } };
  }
  if (!isNonEmptyString(raw.reason) || raw.reason.length > MAX_REASON_LEN) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason is invalid' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_RE.test(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' } };
  }

  return {
    ok: true,
    value: {
      readingId: raw.readingId,
      operatorId: raw.operatorId,
      reason: raw.reason,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };

export async function withdrawEnergyReading(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<EnergyReadingWithdrawResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? defaultClock;

  // Idempotency: replay of same key returns the original outcome.
  const existing = await deps.withdrawRepo.findByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    if (existing.readingId !== req.readingId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different reading',
        },
      };
    }
    return {
      ok: true,
      value: {
        readingId: existing.readingId,
        status: 'withdrawn',
        withdrawnAt: existing.withdrawnAt,
        idempotencyKey: existing.idempotencyKey,
      },
    };
  }

  const reading = await deps.readingRepo.findById(req.readingId);
  if (!reading) {
    return { ok: false, error: { code: 'READING_NOT_FOUND', message: 'reading not found' } };
  }
  if (reading.status === 'withdrawn') {
    return { ok: false, error: { code: 'ALREADY_WITHDRAWN', message: 'reading already withdrawn' } };
  }

  const withdrawnAt = clock.now().toISOString();
  await deps.readingRepo.markWithdrawn(req.readingId, withdrawnAt);
  await deps.withdrawRepo.insert({
    readingId: req.readingId,
    operatorId: req.operatorId,
    reason: req.reason,
    idempotencyKey: req.idempotencyKey,
    withdrawnAt,
  });

  return {
    ok: true,
    value: {
      readingId: req.readingId,
      status: 'withdrawn',
      withdrawnAt,
      idempotencyKey: req.idempotencyKey,
    },
  };
}

export interface InMemoryStore {
  readings: Map<string, ReadingRecord>;
  withdraws: Map<string, WithdrawRecord>;
}

export function createInMemoryDeps(store?: InMemoryStore, clock?: Clock): HandlerDeps & { store: InMemoryStore } {
  const s: InMemoryStore = store ?? { readings: new Map(), withdraws: new Map() };
  const readingRepo: ReadingRepo = {
    async findById(readingId) {
      return s.readings.get(readingId) ?? null;
    },
    async markWithdrawn(readingId, withdrawnAt) {
      const rec = s.readings.get(readingId);
      if (!rec) {
        throw new Error(`reading ${readingId} vanished`);
      }
      s.readings.set(readingId, { ...rec, status: 'withdrawn', withdrawnAt });
    },
  };
  const withdrawRepo: WithdrawRepo = {
    async findByIdempotencyKey(key) {
      return s.withdraws.get(key) ?? null;
    },
    async insert(record) {
      s.withdraws.set(record.idempotencyKey, record);
    },
  };
  return { readingRepo, withdrawRepo, clock, store: s };
}

export function newReadingId(): string {
  return `rd_${randomUUID().replace(/-/g, '')}`;
}
