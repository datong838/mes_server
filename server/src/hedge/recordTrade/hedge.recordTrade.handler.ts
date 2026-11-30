import { createHash } from 'node:crypto';

export type HedgeSide = 'BUY' | 'SELL';

export interface RecordTradeRequest {
  readonly accountId: string;
  readonly instrumentId: string;
  readonly side: HedgeSide;
  readonly quantity: number;
  readonly price: number;
  readonly tradeTime: string;
  readonly idempotencyKey: string;
  readonly hedgeGroupId?: string;
  readonly note?: string;
}

export interface RecordTradeResponse {
  readonly tradeId: string;
  readonly accountId: string;
  readonly instrumentId: string;
  readonly side: HedgeSide;
  readonly quantity: number;
  readonly price: number;
  readonly notional: number;
  readonly tradeTime: string;
  readonly idempotencyKey: string;
  readonly hedgeGroupId: string | null;
  readonly createdAt: string;
  readonly duplicate: boolean;
}

export type HedgeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_SIDE'
  | 'INVALID_NUMBER'
  | 'INVALID_TIME'
  | 'DUPLICATE_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HedgeError {
  readonly code: HedgeErrorCode;
  readonly message: string;
  readonly field?: string;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HedgeError };

export interface TradeRecordEntity {
  readonly tradeId: string;
  readonly accountId: string;
  readonly instrumentId: string;
  readonly side: HedgeSide;
  readonly quantity: number;
  readonly price: number;
  readonly notional: number;
  readonly tradeTime: string;
  readonly idempotencyKey: string;
  readonly hedgeGroupId: string | null;
  readonly note: string | null;
  readonly createdAt: string;
}

export interface TradeRepo {
  findByIdempotencyKey(key: string): Promise<TradeRecordEntity | null>;
  insert(entity: TradeRecordEntity): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  readonly repo: TradeRepo;
  readonly clock: Clock;
  readonly idGenerator: IdGenerator;
}

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const INSTRUMENT_ID_RE = /^[A-Za-z0-9._-]{2,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function fail(code: HedgeErrorCode, message: string, field?: string): HandlerResult<never> {
  return field === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, field } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
  input: Record<string, unknown>,
  field: string,
  re: RegExp,
  label: string,
): HandlerResult<string> {
  const raw = input[field];
  if (raw === undefined || raw === null) {
    return fail('MISSING_FIELD', `missing required field: ${field}`, field);
  }
  if (typeof raw !== 'string') {
    return fail('INVALID_ARGUMENT', `${field} must be a string`, field);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return fail('MISSING_FIELD', `field ${field} must not be empty`, field);
  }
  if (!re.test(trimmed)) {
    return fail('INVALID_ARGUMENT', `${field} is not a valid ${label}`, field);
  }
  return { ok: true, value: trimmed };
}

function requirePositiveNumber(input: Record<string, unknown>, field: string): HandlerResult<number> {
  const raw = input[field];
  if (raw === undefined || raw === null) {
    return fail('MISSING_FIELD', `missing required field: ${field}`, field);
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fail('INVALID_NUMBER', `${field} must be a finite number`, field);
  }
  if (raw <= 0) {
    return fail('INVALID_NUMBER', `${field} must be greater than 0`, field);
  }
  return { ok: true, value: raw };
}

function parseSide(input: Record<string, unknown>): HandlerResult<HedgeSide> {
  const raw = input['side'];
  if (raw === undefined || raw === null) {
    return fail('MISSING_FIELD', 'missing required field: side', 'side');
  }
  if (typeof raw !== 'string') {
    return fail('INVALID_SIDE', 'side must be a string', 'side');
  }
  const normalized = raw.trim().toUpperCase();
  if (normalized === 'BUY' || normalized === 'SELL') {
    return { ok: true, value: normalized };
  }
  return fail('INVALID_SIDE', 'side must be BUY or SELL', 'side');
}

function parseTradeTime(input: Record<string, unknown>): HandlerResult<string> {
  const raw = input['tradeTime'];
  if (raw === undefined || raw === null) {
    return fail('MISSING_FIELD', 'missing required field: tradeTime', 'tradeTime');
  }
  if (typeof raw !== 'string') {
    return fail('INVALID_TIME', 'tradeTime must be an ISO-8601 string', 'tradeTime');
  }
  const trimmed = raw.trim();
  if (!ISO_TIME_RE.test(trimmed)) {
    return fail('INVALID_TIME', 'tradeTime must be an ISO-8601 timestamp with timezone', 'tradeTime');
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return fail('INVALID_TIME', 'tradeTime is not a valid date', 'tradeTime');
  }
  return { ok: true, value: parsed.toISOString() };
}

function parseOptionalString(
  input: Record<string, unknown>,
  field: string,
  re: RegExp,
  label: string,
): HandlerResult<string | null> {
  const raw = input[field];
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return fail('INVALID_ARGUMENT', `${field} must be a string`, field);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  if (!re.test(trimmed)) {
    return fail('INVALID_ARGUMENT', `${field} is not a valid ${label}`, field);
  }
  return { ok: true, value: trimmed };
}

function roundMoney(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function deriveTradeId(idempotencyKey: string): string {
  const digest = createHash('sha256').update(idempotencyKey).digest('hex');
  return `htr_${digest.slice(0, 24)}`;
}

function toResponse(entity: TradeRecordEntity, duplicate: boolean): RecordTradeResponse {
  return {
    tradeId: entity.tradeId,
    accountId: entity.accountId,
    instrumentId: entity.instrumentId,
    side: entity.side,
    quantity: entity.quantity,
    price: entity.price,
    notional: entity.notional,
    tradeTime: entity.tradeTime,
    idempotencyKey: entity.idempotencyKey,
    hedgeGroupId: entity.hedgeGroupId,
    createdAt: entity.createdAt,
    duplicate,
  };
}

export function validateRecordTradeRequest(input: unknown): HandlerResult<RecordTradeRequest> {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request payload must be an object');
  }

  const accountId = requireString(input, 'accountId', ACCOUNT_ID_RE, 'account id');
  if (!accountId.ok) return accountId;

  const instrumentId = requireString(input, 'instrumentId', INSTRUMENT_ID_RE, 'instrument id');
  if (!instrumentId.ok) return instrumentId;

  const side = parseSide(input);
  if (!side.ok) return side;

  const quantity = requirePositiveNumber(input, 'quantity');
  if (!quantity.ok) return quantity;

  const price = requirePositiveNumber(input, 'price');
  if (!price.ok) return price;

  const tradeTime = parseTradeTime(input);
  if (!tradeTime.ok) return tradeTime;

  const idempotencyKey = requireString(input, 'idempotencyKey', IDEMPOTENCY_KEY_RE, 'idempotency key');
  if (!idempotencyKey.ok) return idempotencyKey;

  const hedgeGroupId = parseOptionalString(input, 'hedgeGroupId', ACCOUNT_ID_RE, 'hedge group id');
  if (!hedgeGroupId.ok) return hedgeGroupId;

  const note = parseOptionalString(input, 'note', /^[\s\S]{1,512}$/, 'note');
  if (!note.ok) return note;

  return {
    ok: true,
    value: {
      accountId: accountId.value,
      instrumentId: instrumentId.value,
      side: side.value,
      quantity: quantity.value,
      price: price.value,
      tradeTime: tradeTime.value,
      idempotencyKey: idempotencyKey.value,
      hedgeGroupId: hedgeGroupId.value ?? undefined,
      note: note.value ?? undefined,
    },
  };
}

export async function recordTrade(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<RecordTradeResponse>> {
  const validated = validateRecordTradeRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  try {
    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing !== null) {
      if (
        existing.accountId !== req.accountId ||
        existing.instrumentId !== req.instrumentId ||
        existing.side !== req.side ||
        existing.quantity !== req.quantity ||
        existing.price !== req.price
      ) {
        return fail(
          'DUPLICATE_CONFLICT',
          'idempotencyKey already used with a different trade payload',
          'idempotencyKey',
        );
      }
      return { ok: true, value: toResponse(existing, true) };
    }

    const createdAt = deps.clock.now().toISOString();
    const entity: TradeRecordEntity = {
      tradeId: deps.idGenerator.next(),
      accountId: req.accountId,
      instrumentId: req.instrumentId,
      side: req.side,
      quantity: req.quantity,
      price: req.price,
      notional: roundMoney(req.quantity * req.price),
      tradeTime: req.tradeTime,
      idempotencyKey: req.idempotencyKey,
      hedgeGroupId: req.hedgeGroupId ?? null,
      note: req.note ?? null,
      createdAt,
    };

    await deps.repo.insert(entity);

    const afterInsert = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (afterInsert !== null && afterInsert.tradeId !== entity.tradeId) {
      return { ok: true, value: toResponse(afterInsert, true) };
    }

    return { ok: true, value: toResponse(entity, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error while recording trade';
    return fail('INTERNAL_ERROR', message);
  }
}

export function createInMemoryTradeRepo(): TradeRepo {
  const store = new Map<string, TradeRecordEntity>();
  return {
    async findByIdempotencyKey(key: string): Promise<TradeRecordEntity | null> {
      return store.get(key) ?? null;
    },
    async insert(entity: TradeRecordEntity): Promise<void> {
      if (store.has(entity.idempotencyKey)) {
        throw new Error(`duplicate idempotencyKey: ${entity.idempotencyKey}`);
      }
      store.set(entity.idempotencyKey, entity);
    },
  };
}

export function createSequentialIdGenerator(prefix = 'htr'): IdGenerator {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `${prefix}_${counter.toString().padStart(10, '0')}`;
    },
  };
}

export function createFixedClock(iso: string): Clock {
  const fixed = new Date(iso);
  return {
    now(): Date {
      return new Date(fixed.getTime());
    },
  };
}

export { deriveTradeId };
