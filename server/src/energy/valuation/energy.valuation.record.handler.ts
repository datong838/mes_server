import { randomUUID } from 'node:crypto';

export type ValuationRecordStatus = 'draft' | 'submitted' | 'confirmed' | 'rejected';

export interface ValuationRecordInput {
  readonly tenantId: string;
  readonly siteId: string;
  readonly period: string;
  readonly energyType: string;
  readonly quantity: number;
  readonly unit: string;
  readonly unitPrice: number;
  readonly currency: string;
  readonly valuationDate: string;
  readonly remark?: string;
  readonly idempotencyKey: string;
}

export interface ValuationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly siteId: string;
  readonly period: string;
  readonly energyType: string;
  readonly quantity: number;
  readonly unit: string;
  readonly unitPrice: number;
  readonly amount: number;
  readonly currency: string;
  readonly valuationDate: string;
  readonly remark: string | null;
  readonly status: ValuationRecordStatus;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_NUMBER'
  | 'INVALID_PERIOD'
  | 'INVALID_DATE'
  | 'DUPLICATE_IDEMPOTENCY_KEY'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly field?: string;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface ValuationRecordRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ValuationRecord | null>;
  insert(record: ValuationRecord): Promise<ValuationRecord>;
  findById(tenantId: string, id: string): Promise<ValuationRecord | null>;
}

export class InMemoryValuationRecordRepo implements ValuationRecordRepo {
  private readonly byId = new Map<string, ValuationRecord>();
  private readonly byIdempotency = new Map<string, string>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ValuationRecord | null> {
    const id = this.byIdempotency.get(this.key(tenantId, idempotencyKey));
    if (id === undefined) {
      return null;
    }
    return this.byId.get(id) ?? null;
  }

  async insert(record: ValuationRecord): Promise<ValuationRecord> {
    const k = this.key(record.tenantId, record.idempotencyKey);
    const existingId = this.byIdempotency.get(k);
    if (existingId !== undefined) {
      const existing = this.byId.get(existingId);
      if (existing !== undefined) {
        return existing;
      }
    }
    this.byId.set(record.id, record);
    this.byIdempotency.set(k, record.id);
    return record;
  }

  async findById(tenantId: string, id: string): Promise<ValuationRecord | null> {
    const record = this.byId.get(id);
    if (record === undefined || record.tenantId !== tenantId) {
      return null;
    }
    return record;
  }
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function fail(code: ErrorCode, message: string, field?: string): HandlerResult<never> {
  const error: HandlerError = field === undefined ? { code, message } : { code, message, field };
  return { ok: false, error };
}

export function validateValuationRecordInput(raw: unknown): HandlerResult<ValuationRecordInput> {
  if (typeof raw !== 'object' || raw === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const body = raw as Record<string, unknown>;

  const requiredStrings: ReadonlyArray<readonly [string, string]> = [
    ['tenantId', 'tenantId'],
    ['siteId', 'siteId'],
    ['period', 'period'],
    ['energyType', 'energyType'],
    ['unit', 'unit'],
    ['currency', 'currency'],
    ['valuationDate', 'valuationDate'],
    ['idempotencyKey', 'idempotencyKey'],
  ];
  for (const [field, label] of requiredStrings) {
    if (!isNonEmptyString(body[field])) {
      return fail('MISSING_FIELD', `${label} is required`, field);
    }
  }

  const tenantId = body['tenantId'] as string;
  const siteId = body['siteId'] as string;
  const period = body['period'] as string;
  const energyType = body['energyType'] as string;
  const unit = body['unit'] as string;
  const currency = body['currency'] as string;
  const valuationDate = body['valuationDate'] as string;
  const idempotencyKey = body['idempotencyKey'] as string;

  if (!PERIOD_RE.test(period)) {
    return fail('INVALID_PERIOD', 'period must be in YYYY-MM format', 'period');
  }
  if (!DATE_RE.test(valuationDate)) {
    return fail('INVALID_DATE', 'valuationDate must be in YYYY-MM-DD format', 'valuationDate');
  }
  if (!CURRENCY_RE.test(currency)) {
    return fail('INVALID_ARGUMENT', 'currency must be a 3-letter ISO code', 'currency');
  }

  const quantity = body['quantity'];
  if (!isFiniteNumber(quantity) || quantity <= 0) {
    return fail('INVALID_NUMBER', 'quantity must be a positive finite number', 'quantity');
  }
  const unitPrice = body['unitPrice'];
  if (!isFiniteNumber(unitPrice) || unitPrice < 0) {
    return fail('INVALID_NUMBER', 'unitPrice must be a non-negative finite number', 'unitPrice');
  }

  const remarkRaw = body['remark'];
  if (remarkRaw !== undefined && remarkRaw !== null && typeof remarkRaw !== 'string') {
    return fail('INVALID_ARGUMENT', 'remark must be a string when provided', 'remark');
  }
  const remark = typeof remarkRaw === 'string' ? remarkRaw : undefined;

  const input: ValuationRecordInput = {
    tenantId,
    siteId,
    period,
    energyType,
    quantity,
    unit,
    unitPrice,
    currency,
    valuationDate,
    idempotencyKey,
    ...(remark === undefined ? {} : { remark }),
  };
  return { ok: true, data: input };
}

export interface ValuationRecordServiceDeps {
  readonly repo: ValuationRecordRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export class ValuationRecordService {
  private readonly repo: ValuationRecordRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ValuationRecordServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async record(input: ValuationRecordInput): Promise<HandlerResult<ValuationRecord>> {
    const existing = await this.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
    if (existing !== null) {
      return { ok: true, data: existing };
    }

    const timestamp = this.now().toISOString();
    const amount = round2(input.quantity * input.unitPrice);
    const record: ValuationRecord = {
      id: this.newId(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      period: input.period,
      energyType: input.energyType,
      quantity: input.quantity,
      unit: input.unit,
      unitPrice: input.unitPrice,
      amount,
      currency: input.currency,
      valuationDate: input.valuationDate,
      remark: input.remark ?? null,
      status: 'submitted',
      idempotencyKey: input.idempotencyKey,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const persisted = await this.repo.insert(record);
    return { ok: true, data: persisted };
  }

  async get(tenantId: string, id: string): Promise<HandlerResult<ValuationRecord>> {
    if (!isNonEmptyString(tenantId)) {
      return fail('MISSING_FIELD', 'tenantId is required', 'tenantId');
    }
    if (!isNonEmptyString(id)) {
      return fail('MISSING_FIELD', 'id is required', 'id');
    }
    const record = await this.repo.findById(tenantId, id);
    if (record === null) {
      return fail('NOT_FOUND', `valuation record ${id} not found`);
    }
    return { ok: true, data: record };
  }
}

export interface HandlerContext {
  readonly service: ValuationRecordService;
}

export async function handleEnergyValuationRecord(
  ctx: HandlerContext,
  rawBody: unknown,
): Promise<HandlerResult<ValuationRecord>> {
  const validated = validateValuationRecordInput(rawBody);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await ctx.service.record(validated.data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export async function handleEnergyValuationRecordGet(
  ctx: HandlerContext,
  tenantId: unknown,
  id: unknown,
): Promise<HandlerResult<ValuationRecord>> {
  if (!isNonEmptyString(tenantId)) {
    return fail('MISSING_FIELD', 'tenantId is required', 'tenantId');
  }
  if (!isNonEmptyString(id)) {
    return fail('MISSING_FIELD', 'id is required', 'id');
  }
  try {
    return await ctx.service.get(tenantId, id);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}
