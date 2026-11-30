import { randomUUID } from 'node:crypto';

export type FormulaStatus = 'draft' | 'published' | 'archived';

export interface FormulaDraftRecord {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  expression: string;
  status: FormulaStatus;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDraftInput {
  tenantId: string;
  code: string;
  name: string;
  expression: string;
  createdBy: string;
  idempotencyKey: string;
}

export interface CreateDraftResult {
  formula: FormulaDraftRecord;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'DUPLICATE_CODE'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface FormulaRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<FormulaDraftRecord | null>;
  findByCode(tenantId: string, code: string): Promise<FormulaDraftRecord | null>;
  insert(record: FormulaDraftRecord, idempotencyKey: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: FormulaRepo;
  clock?: Clock;
  ids?: IdGenerator;
}

const CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{1,63}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResponse<never> {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

function validate(input: unknown): HandlerResponse<CreateDraftInput> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of ['tenantId', 'code', 'name', 'expression', 'createdBy'] as const) {
    if (!isNonEmptyString(raw[field])) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return fail('INVALID_ARGUMENT', 'missing or empty required fields', { fields: missing });
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return fail('MISSING_IDEMPOTENCY_KEY', 'idempotencyKey header is required');
  }
  const tenantId = (raw['tenantId'] as string).trim();
  const code = (raw['code'] as string).trim();
  const name = (raw['name'] as string).trim();
  const expression = (raw['expression'] as string).trim();
  const createdBy = (raw['createdBy'] as string).trim();
  const idempotencyKey = (raw['idempotencyKey'] as string).trim();

  if (tenantId.length > 64) {
    return fail('INVALID_ARGUMENT', 'tenantId too long', { field: 'tenantId', maxLength: 64 });
  }
  if (!CODE_PATTERN.test(code)) {
    return fail('INVALID_ARGUMENT', 'code format invalid', { field: 'code', pattern: CODE_PATTERN.source });
  }
  if (name.length > 128) {
    return fail('INVALID_ARGUMENT', 'name too long', { field: 'name', maxLength: 128 });
  }
  if (expression.length > 4096) {
    return fail('INVALID_ARGUMENT', 'expression too long', { field: 'expression', maxLength: 4096 });
  }
  if (!IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey format invalid', { field: 'idempotencyKey' });
  }

  return {
    ok: true,
    data: { tenantId, code, name, expression, createdBy, idempotencyKey },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIds: IdGenerator = { next: () => randomUUID() };

export async function createFormulaDraft(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResponse<CreateDraftResult>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const clock = deps.clock ?? defaultClock;
  const ids = deps.ids ?? defaultIds;

  try {
    const replay = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay !== null) {
      return { ok: true, data: { formula: replay, idempotentReplay: true } };
    }

    const existing = await deps.repo.findByCode(req.tenantId, req.code);
    if (existing !== null) {
      return fail('DUPLICATE_CODE', 'formula code already exists in tenant', {
        code: req.code,
        existingId: existing.id,
      });
    }

    const now = clock.now().toISOString();
    const record: FormulaDraftRecord = {
      id: ids.next(),
      tenantId: req.tenantId,
      code: req.code,
      name: req.name,
      expression: req.expression,
      status: 'draft',
      version: 1,
      createdBy: req.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    await deps.repo.insert(record, req.idempotencyKey);
    return { ok: true, data: { formula: record, idempotentReplay: false } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return fail('INTERNAL_ERROR', 'failed to create formula draft', { cause: message });
  }
}

export interface InMemoryFormulaRepoOptions {
  failOnInsert?: boolean;
}

export class InMemoryFormulaRepo implements FormulaRepo {
  private readonly byIdempotency = new Map<string, FormulaDraftRecord>();
  private readonly byCode = new Map<string, FormulaDraftRecord>();
  private readonly failOnInsert: boolean;

  constructor(options: InMemoryFormulaRepoOptions = {}) {
    this.failOnInsert = options.failOnInsert ?? false;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  private codeKey(tenantId: string, code: string): string {
    return `${tenantId}::${code}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<FormulaDraftRecord | null> {
    return this.byIdempotency.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async findByCode(tenantId: string, code: string): Promise<FormulaDraftRecord | null> {
    return this.byCode.get(this.codeKey(tenantId, code)) ?? null;
  }

  async insert(record: FormulaDraftRecord, idempotencyKey: string): Promise<void> {
    if (this.failOnInsert) {
      throw new Error('simulated insert failure');
    }
    this.byIdempotency.set(this.idemKey(record.tenantId, idempotencyKey), record);
    this.byCode.set(this.codeKey(record.tenantId, record.code), record);
  }
}
