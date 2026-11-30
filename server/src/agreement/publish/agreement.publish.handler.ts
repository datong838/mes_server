import { randomUUID } from 'node:crypto';

export type AgreementStatus = 'draft' | 'published' | 'archived';

export interface AgreementRecord {
  agreementId: string;
  tenantId: string;
  title: string;
  status: AgreementStatus;
  version: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface PublishAgreementRequest {
  tenantId: string;
  agreementId: string;
  expectedVersion: number;
  idempotencyKey: string;
  operatorId: string;
}

export interface PublishAgreementResponse {
  agreementId: string;
  status: AgreementStatus;
  version: number;
  publishedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface AgreementRepo {
  findById(tenantId: string, agreementId: string): Promise<AgreementRecord | null>;
  save(record: AgreementRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<PublishAgreementResponse | null>;
  put(tenantId: string, key: string, value: PublishAgreementResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface PublishDeps {
  agreementRepo: AgreementRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): HandlerResult<PublishAgreementRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];

  if (!isNonEmptyString(raw['tenantId']) || !ID_PATTERN.test(raw['tenantId'])) missing.push('tenantId');
  if (!isNonEmptyString(raw['agreementId']) || !ID_PATTERN.test(raw['agreementId'])) missing.push('agreementId');
  if (!isNonEmptyString(raw['idempotencyKey']) || raw['idempotencyKey'].length > 128) missing.push('idempotencyKey');
  if (!isNonEmptyString(raw['operatorId']) || !ID_PATTERN.test(raw['operatorId'])) missing.push('operatorId');

  const expectedVersion = raw['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    missing.push('expectedVersion');
  }

  if (missing.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'invalid request fields', details: { fields: missing } },
    };
  }

  return {
    ok: true,
    value: {
      tenantId: raw['tenantId'] as string,
      agreementId: raw['agreementId'] as string,
      expectedVersion: expectedVersion as number,
      idempotencyKey: raw['idempotencyKey'] as string,
      operatorId: raw['operatorId'] as string,
    },
  };
}

export async function publishAgreement(
  input: unknown,
  deps: PublishDeps,
): Promise<HandlerResult<PublishAgreementResponse>> {
  const validated = validate(input);
  if (!validated.ok) return validated;
  const req = validated.value;

  const replay = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (replay !== null) {
    if (replay.agreementId !== req.agreementId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotency key already used for a different agreement',
          details: { agreementId: replay.agreementId },
        },
      };
    }
    return { ok: true, value: { ...replay, idempotentReplay: true } };
  }

  const record = await deps.agreementRepo.findById(req.tenantId, req.agreementId);
  if (record === null) {
    return {
      ok: false,
      error: { code: 'NOT_FOUND', message: 'agreement not found', details: { agreementId: req.agreementId } },
    };
  }

  if (record.version !== req.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'agreement version mismatch',
        details: { expected: req.expectedVersion, actual: record.version },
      },
    };
  }

  if (record.status !== 'draft') {
    return {
      ok: false,
      error: {
        code: 'INVALID_STATE',
        message: 'only draft agreements can be published',
        details: { status: record.status },
      },
    };
  }

  const now = deps.clock.now();
  const publishedAt = now.toISOString();
  const nextVersion = record.version + 1;

  const updated: AgreementRecord = {
    ...record,
    status: 'published',
    version: nextVersion,
    publishedAt,
    updatedAt: publishedAt,
  };
  await deps.agreementRepo.save(updated);

  const response: PublishAgreementResponse = {
    agreementId: updated.agreementId,
    status: updated.status,
    version: updated.version,
    publishedAt,
    idempotentReplay: false,
  };
  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);

  return { ok: true, value: response };
}

export function createInMemoryDeps(seed: AgreementRecord[] = []): PublishDeps {
  const agreements = new Map<string, AgreementRecord>();
  for (const item of seed) {
    agreements.set(`${item.tenantId}:${item.agreementId}`, { ...item });
  }
  const idempotency = new Map<string, PublishAgreementResponse>();

  return {
    agreementRepo: {
      async findById(tenantId, agreementId) {
        const found = agreements.get(`${tenantId}:${agreementId}`);
        return found ? { ...found } : null;
      },
      async save(record) {
        agreements.set(`${record.tenantId}:${record.agreementId}`, { ...record });
      },
    },
    idempotencyRepo: {
      async get(tenantId, key) {
        const found = idempotency.get(`${tenantId}:${key}`);
        return found ? { ...found } : null;
      },
      async put(tenantId, key, value) {
        idempotency.set(`${tenantId}:${key}`, { ...value });
      },
    },
    clock: { now: () => new Date() },
  };
}

export function newAgreementId(): string {
  return randomUUID();
}
