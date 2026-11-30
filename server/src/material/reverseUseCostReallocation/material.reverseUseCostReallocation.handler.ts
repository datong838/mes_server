import { createHash } from 'node:crypto';

export type MaterialReverseUseCostReallocationRequest = {
  tenantId: string;
  idempotencyKey: string;
  materialDocId: string;
  reversalDocId: string;
  costCenterId: string;
  currency: string;
  amount: number;
  reason: string;
  operatorId: string;
  occurredAt: string;
};

export type MaterialReverseUseCostReallocationResponse = {
  reallocationId: string;
  status: 'APPLIED' | 'DUPLICATED';
  materialDocId: string;
  reversalDocId: string;
  costCenterId: string;
  currency: string;
  amount: number;
  appliedAt: string;
  idempotencyKey: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_AMOUNT'
  | 'INVALID_CURRENCY'
  | 'INVALID_DATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_FOUND';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export type ReallocationRecord = {
  reallocationId: string;
  tenantId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  materialDocId: string;
  reversalDocId: string;
  costCenterId: string;
  currency: string;
  amount: number;
  reason: string;
  operatorId: string;
  occurredAt: string;
  appliedAt: string;
};

export interface ReallocationRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ReallocationRecord | null>;
  insert(record: ReallocationRecord): Promise<void>;
}

export interface MaterialDocRepo {
  exists(tenantId: string, materialDocId: string): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export type HandlerDeps = {
  reallocationRepo: ReallocationRepo;
  materialDocRepo: MaterialDocRepo;
  clock: Clock;
  idGenerator: IdGenerator;
};

const CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fingerprint(req: MaterialReverseUseCostReallocationRequest): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    materialDocId: req.materialDocId,
    reversalDocId: req.reversalDocId,
    costCenterId: req.costCenterId,
    currency: req.currency,
    amount: req.amount,
    reason: req.reason,
    operatorId: req.operatorId,
    occurredAt: req.occurredAt,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function validateRequest(
  raw: unknown,
): HandlerResult<MaterialReverseUseCostReallocationRequest> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const r = raw as Record<string, unknown>;

  const requiredStrings: Array<keyof MaterialReverseUseCostReallocationRequest> = [
    'tenantId',
    'idempotencyKey',
    'materialDocId',
    'reversalDocId',
    'costCenterId',
    'currency',
    'reason',
    'operatorId',
    'occurredAt',
  ];
  for (const key of requiredStrings) {
    if (!isNonEmptyString(r[key])) {
      return { ok: false, code: 'MISSING_FIELD', message: `field '${key}' is required and must be a non-empty string` };
    }
  }

  const amount = r['amount'];
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    return { ok: false, code: 'INVALID_AMOUNT', message: "field 'amount' must be a positive finite number" };
  }

  const currency = r['currency'] as string;
  if (!CURRENCY_RE.test(currency)) {
    return { ok: false, code: 'INVALID_CURRENCY', message: "field 'currency' must be a 3-letter uppercase ISO code" };
  }

  const occurredAt = r['occurredAt'] as string;
  if (!ISO_DATE_RE.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
    return { ok: false, code: 'INVALID_DATE', message: "field 'occurredAt' must be an ISO-8601 datetime" };
  }

  return {
    ok: true,
    value: {
      tenantId: r['tenantId'] as string,
      idempotencyKey: r['idempotencyKey'] as string,
      materialDocId: r['materialDocId'] as string,
      reversalDocId: r['reversalDocId'] as string,
      costCenterId: r['costCenterId'] as string,
      currency,
      amount,
      reason: r['reason'] as string,
      operatorId: r['operatorId'] as string,
      occurredAt,
    },
  };
}

export async function handleReverseUseCostReallocation(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<MaterialReverseUseCostReallocationResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const requestFingerprint = fingerprint(req);

  const existing = await deps.reallocationRepo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey already used with a different payload',
      };
    }
    return {
      ok: true,
      value: {
        reallocationId: existing.reallocationId,
        status: 'DUPLICATED',
        materialDocId: existing.materialDocId,
        reversalDocId: existing.reversalDocId,
        costCenterId: existing.costCenterId,
        currency: existing.currency,
        amount: existing.amount,
        appliedAt: existing.appliedAt,
        idempotencyKey: existing.idempotencyKey,
      },
    };
  }

  const materialExists = await deps.materialDocRepo.exists(req.tenantId, req.materialDocId);
  if (!materialExists) {
    return { ok: false, code: 'NOT_FOUND', message: `material doc '${req.materialDocId}' not found` };
  }

  const appliedAt = deps.clock.now().toISOString();
  const record: ReallocationRecord = {
    reallocationId: deps.idGenerator.next(),
    tenantId: req.tenantId,
    idempotencyKey: req.idempotencyKey,
    requestFingerprint,
    materialDocId: req.materialDocId,
    reversalDocId: req.reversalDocId,
    costCenterId: req.costCenterId,
    currency: req.currency,
    amount: req.amount,
    reason: req.reason,
    operatorId: req.operatorId,
    occurredAt: req.occurredAt,
    appliedAt,
  };

  await deps.reallocationRepo.insert(record);

  return {
    ok: true,
    value: {
      reallocationId: record.reallocationId,
      status: 'APPLIED',
      materialDocId: record.materialDocId,
      reversalDocId: record.reversalDocId,
      costCenterId: record.costCenterId,
      currency: record.currency,
      amount: record.amount,
      appliedAt: record.appliedAt,
      idempotencyKey: record.idempotencyKey,
    },
  };
}
