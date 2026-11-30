import { createHash } from 'node:crypto';

export type ExpenseStatus = 'draft' | 'submitted' | 'approved' | 'rejected';

export interface ExpenseDraftRecord {
  id: string;
  tenantId: string;
  employeeId: string;
  status: ExpenseStatus;
  version: number;
  amountCents: number;
  currency: string;
  category: string;
  description: string;
  occurredAt: string;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  tenantId: string;
  employeeId: string;
  expenseId: string;
  expectedVersion: number;
  idempotencyKey: string;
  patch: {
    amountCents?: number;
    currency?: string;
    category?: string;
    description?: string;
    occurredAt?: string;
  };
}

export interface ReviseDraftResponse {
  ok: true;
  expense: ExpenseDraftRecord;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATUS'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ErrorResult {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type ReviseDraftResult = ReviseDraftResponse | ErrorResult;

export interface ExpenseRepo {
  findById(tenantId: string, expenseId: string): Promise<ExpenseDraftRecord | null>;
  update(record: ExpenseDraftRecord): Promise<ExpenseDraftRecord>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<{ requestHash: string; response: ReviseDraftResponse } | null>;
  put(key: string, requestHash: string, response: ReviseDraftResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface Deps {
  expenseRepo: ExpenseRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(code: ErrorCode, message: string): ErrorResult {
  return { ok: false, code, message };
}

interface ValidatedPatch {
  amountCents?: number;
  currency?: string;
  category?: string;
  description?: string;
  occurredAt?: string;
}

interface ValidatedInput {
  tenantId: string;
  employeeId: string;
  expenseId: string;
  expectedVersion: number;
  idempotencyKey: string;
  patch: ValidatedPatch;
}

function validate(input: unknown): ValidatedInput | ErrorResult {
  if (!isPlainObject(input)) {
    return fail('INVALID_INPUT', 'request body must be an object');
  }
  const tenantId = input['tenantId'];
  const employeeId = input['employeeId'];
  const expenseId = input['expenseId'];
  const expectedVersion = input['expectedVersion'];
  const idempotencyKey = input['idempotencyKey'];
  const rawPatch = input['patch'];

  if (!isNonEmptyString(tenantId)) {
    return fail('INVALID_INPUT', 'tenantId is required');
  }
  if (!isNonEmptyString(employeeId)) {
    return fail('INVALID_INPUT', 'employeeId is required');
  }
  if (!isNonEmptyString(expenseId)) {
    return fail('INVALID_INPUT', 'expenseId is required');
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return fail('INVALID_INPUT', 'expectedVersion must be a positive integer');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return fail('INVALID_INPUT', 'idempotencyKey is required');
  }
  if (!isPlainObject(rawPatch)) {
    return fail('INVALID_INPUT', 'patch must be an object');
  }

  const patch: ValidatedPatch = {};

  const amountCents = rawPatch['amountCents'];
  if (amountCents !== undefined) {
    if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
      return fail('INVALID_INPUT', 'patch.amountCents must be a positive integer');
    }
    patch.amountCents = amountCents;
  }

  const currency = rawPatch['currency'];
  if (currency !== undefined) {
    if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) {
      return fail('INVALID_INPUT', 'patch.currency must be a 3-letter uppercase code');
    }
    patch.currency = currency;
  }

  const category = rawPatch['category'];
  if (category !== undefined) {
    if (!isNonEmptyString(category)) {
      return fail('INVALID_INPUT', 'patch.category must be a non-empty string');
    }
    patch.category = category;
  }

  const description = rawPatch['description'];
  if (description !== undefined) {
    if (typeof description !== 'string') {
      return fail('INVALID_INPUT', 'patch.description must be a string');
    }
    patch.description = description;
  }

  const occurredAt = rawPatch['occurredAt'];
  if (occurredAt !== undefined) {
    if (typeof occurredAt !== 'string' || !DATE_RE.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
      return fail('INVALID_INPUT', 'patch.occurredAt must be an ISO date string');
    }
    patch.occurredAt = occurredAt;
  }

  if (Object.keys(patch).length === 0) {
    return fail('INVALID_INPUT', 'patch must contain at least one field');
  }

  return { tenantId, employeeId, expenseId, expectedVersion, idempotencyKey, patch };
}

function hashRequest(req: ValidatedInput): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    employeeId: req.employeeId,
    expenseId: req.expenseId,
    expectedVersion: req.expectedVersion,
    patch: {
      amountCents: req.patch.amountCents ?? null,
      currency: req.patch.currency ?? null,
      category: req.patch.category ?? null,
      description: req.patch.description ?? null,
      occurredAt: req.patch.occurredAt ?? null,
    },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export async function reviseDraft(input: unknown, deps: Deps): Promise<ReviseDraftResult> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as ErrorResult;
  }
  const req = validated as ValidatedInput;

  try {
    const requestHash = hashRequest(req);
    const idemKey = `${req.tenantId}:${req.idempotencyKey}`;

    const existing = await deps.idempotencyRepo.get(idemKey);
    if (existing !== null) {
      if (existing.requestHash !== requestHash) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with a different request payload');
      }
      return { ...existing.response, idempotentReplay: true };
    }

    const record = await deps.expenseRepo.findById(req.tenantId, req.expenseId);
    if (record === null) {
      return fail('NOT_FOUND', 'expense not found');
    }
    if (record.employeeId !== req.employeeId) {
      return fail('FORBIDDEN', 'expense does not belong to the requesting employee');
    }
    if (record.status !== 'draft') {
      return fail('INVALID_STATUS', `expense in status '${record.status}' cannot be revised`);
    }
    if (record.version !== req.expectedVersion) {
      return fail('VERSION_CONFLICT', `expected version ${req.expectedVersion} but found ${record.version}`);
    }

    const updated: ExpenseDraftRecord = {
      ...record,
      amountCents: req.patch.amountCents ?? record.amountCents,
      currency: req.patch.currency ?? record.currency,
      category: req.patch.category ?? record.category,
      description: req.patch.description ?? record.description,
      occurredAt: req.patch.occurredAt ?? record.occurredAt,
      version: record.version + 1,
      updatedAt: deps.clock.now().toISOString(),
    };

    const saved = await deps.expenseRepo.update(updated);

    const response: ReviseDraftResponse = { ok: true, expense: saved, idempotentReplay: false };
    await deps.idempotencyRepo.put(idemKey, requestHash, response);
    return response;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export function createInMemoryDeps(seed: ExpenseDraftRecord[], clock: Clock): Deps {
  const store = new Map<string, ExpenseDraftRecord>();
  for (const rec of seed) {
    store.set(`${rec.tenantId}:${rec.id}`, { ...rec });
  }
  const idem = new Map<string, { requestHash: string; response: ReviseDraftResponse }>();

  const expenseRepo: ExpenseRepo = {
    async findById(tenantId: string, expenseId: string): Promise<ExpenseDraftRecord | null> {
      const found = store.get(`${tenantId}:${expenseId}`);
      return found === undefined ? null : { ...found };
    },
    async update(record: ExpenseDraftRecord): Promise<ExpenseDraftRecord> {
      const key = `${record.tenantId}:${record.id}`;
      if (!store.has(key)) {
        throw new Error(`expense ${record.id} not found`);
      }
      store.set(key, { ...record });
      return { ...record };
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(key: string): Promise<{ requestHash: string; response: ReviseDraftResponse } | null> {
      const found = idem.get(key);
      return found === undefined ? null : { requestHash: found.requestHash, response: found.response };
    },
    async put(key: string, requestHash: string, response: ReviseDraftResponse): Promise<void> {
      idem.set(key, { requestHash, response });
    },
  };

  return { expenseRepo, idempotencyRepo, clock };
}
