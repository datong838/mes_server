import { randomUUID } from 'node:crypto';

export type PurchaseRequestStatus = 'DRAFT' | 'SUBMITTED';

export interface PurchaseRequestDraftRecord {
  requestId: string;
  tenantId: string;
  requesterId: string;
  status: PurchaseRequestStatus;
  submittedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface SubmitRequestDraftInput {
  tenantId: string;
  requesterId: string;
  requestId: string;
  expectedVersion: number;
  idempotencyKey: string;
  remark?: string;
}

export interface SubmitRequestDraftOutput {
  requestId: string;
  status: PurchaseRequestStatus;
  submittedAt: string;
  version: number;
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
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface PurchaseRequestRepo {
  findById(tenantId: string, requestId: string): Promise<PurchaseRequestDraftRecord | null>;
  findIdempotencyRecord(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ requestId: string; fingerprint: string; result: SubmitRequestDraftOutput } | null>;
  saveIdempotencyRecord(
    tenantId: string,
    idempotencyKey: string,
    record: { requestId: string; fingerprint: string; result: SubmitRequestDraftOutput },
  ): Promise<void>;
  markSubmitted(
    tenantId: string,
    requestId: string,
    expectedVersion: number,
    submittedAt: string,
  ): Promise<PurchaseRequestDraftRecord | null>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: PurchaseRequestRepo;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateInput(raw: unknown): HandlerResult<SubmitRequestDraftInput> {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'payload must be an object' } };
  }
  const input = raw as Record<string, unknown>;
  const issues: string[] = [];

  if (!isNonEmptyString(input['tenantId']) || !ID_PATTERN.test(input['tenantId'])) {
    issues.push('tenantId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (!isNonEmptyString(input['requesterId']) || !ID_PATTERN.test(input['requesterId'])) {
    issues.push('requesterId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (!isNonEmptyString(input['requestId']) || !ID_PATTERN.test(input['requestId'])) {
    issues.push('requestId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (
    typeof input['expectedVersion'] !== 'number' ||
    !Number.isInteger(input['expectedVersion']) ||
    (input['expectedVersion'] as number) < 1
  ) {
    issues.push('expectedVersion must be a positive integer');
  }
  if (
    !isNonEmptyString(input['idempotencyKey']) ||
    !IDEMPOTENCY_KEY_PATTERN.test(input['idempotencyKey'])
  ) {
    issues.push('idempotencyKey must match /^[A-Za-z0-9_.:-]{8,128}$/');
  }
  if (input['remark'] !== undefined) {
    if (typeof input['remark'] !== 'string' || input['remark'].length > 500) {
      issues.push('remark must be a string of at most 500 chars');
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'invalid submitRequestDraft payload', details: { issues } },
    };
  }

  const validated: SubmitRequestDraftInput = {
    tenantId: input['tenantId'] as string,
    requesterId: input['requesterId'] as string,
    requestId: input['requestId'] as string,
    expectedVersion: input['expectedVersion'] as number,
    idempotencyKey: input['idempotencyKey'] as string,
  };
  if (typeof input['remark'] === 'string') {
    validated.remark = input['remark'];
  }
  return { ok: true, data: validated };
}

function fingerprintOf(input: SubmitRequestDraftInput): string {
  return [input.tenantId, input.requesterId, input.requestId, String(input.expectedVersion)].join('|');
}

const defaultClock: Clock = { now: () => new Date() };

export function createSubmitRequestDraftHandler(deps: HandlerDeps) {
  const clock = deps.clock ?? defaultClock;

  return async function submitRequestDraft(raw: unknown): Promise<HandlerResult<SubmitRequestDraftOutput>> {
    const validated = validateInput(raw);
    if (!validated.ok) {
      return validated;
    }
    const input = validated.data;
    const fingerprint = fingerprintOf(input);

    const existingIdem = await deps.repo.findIdempotencyRecord(input.tenantId, input.idempotencyKey);
    if (existingIdem) {
      if (existingIdem.fingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used with a different payload',
            details: { requestId: existingIdem.requestId },
          },
        };
      }
      return { ok: true, data: { ...existingIdem.result, idempotentReplay: true } };
    }

    const record = await deps.repo.findById(input.tenantId, input.requestId);
    if (!record) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'purchase request not found', details: { requestId: input.requestId } },
      };
    }
    if (record.requesterId !== input.requesterId) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'purchase request not found', details: { requestId: input.requestId } },
      };
    }
    if (record.status !== 'DRAFT') {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: 'only DRAFT requests can be submitted',
          details: { status: record.status },
        },
      };
    }
    if (record.version !== input.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'expectedVersion does not match current version',
          details: { currentVersion: record.version, expectedVersion: input.expectedVersion },
        },
      };
    }

    const submittedAt = clock.now().toISOString();
    const updated = await deps.repo.markSubmitted(
      input.tenantId,
      input.requestId,
      input.expectedVersion,
      submittedAt,
    );
    if (!updated) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'concurrent modification detected while submitting',
          details: { expectedVersion: input.expectedVersion },
        },
      };
    }

    const result: SubmitRequestDraftOutput = {
      requestId: updated.requestId,
      status: updated.status,
      submittedAt: updated.submittedAt ?? submittedAt,
      version: updated.version,
      idempotentReplay: false,
    };

    await deps.repo.saveIdempotencyRecord(input.tenantId, input.idempotencyKey, {
      requestId: updated.requestId,
      fingerprint,
      result,
    });

    return { ok: true, data: result };
  };
}

export interface InMemorySeed {
  tenantId: string;
  requesterId: string;
  requestId: string;
  version?: number;
  status?: PurchaseRequestStatus;
}

export function createInMemoryPurchaseRequestRepo(seeds: InMemorySeed[] = []): PurchaseRequestRepo {
  const records = new Map<string, PurchaseRequestDraftRecord>();
  const idempotency = new Map<
    string,
    { requestId: string; fingerprint: string; result: SubmitRequestDraftOutput }
  >();

  const keyOf = (tenantId: string, requestId: string): string => `${tenantId}::${requestId}`;
  const idemKeyOf = (tenantId: string, idempotencyKey: string): string => `${tenantId}::${idempotencyKey}`;

  for (const seed of seeds) {
    records.set(keyOf(seed.tenantId, seed.requestId), {
      requestId: seed.requestId,
      tenantId: seed.tenantId,
      requesterId: seed.requesterId,
      status: seed.status ?? 'DRAFT',
      submittedAt: null,
      version: seed.version ?? 1,
      updatedAt: new Date(0).toISOString(),
    });
  }

  return {
    async findById(tenantId, requestId) {
      const found = records.get(keyOf(tenantId, requestId));
      return found ? { ...found } : null;
    },
    async findIdempotencyRecord(tenantId, idempotencyKey) {
      const found = idempotency.get(idemKeyOf(tenantId, idempotencyKey));
      return found ? { ...found, result: { ...found.result } } : null;
    },
    async saveIdempotencyRecord(tenantId, idempotencyKey, record) {
      idempotency.set(idemKeyOf(tenantId, idempotencyKey), {
        requestId: record.requestId,
        fingerprint: record.fingerprint,
        result: { ...record.result },
      });
    },
    async markSubmitted(tenantId, requestId, expectedVersion, submittedAt) {
      const current = records.get(keyOf(tenantId, requestId));
      if (!current || current.version !== expectedVersion || current.status !== 'DRAFT') {
        return null;
      }
      const next: PurchaseRequestDraftRecord = {
        ...current,
        status: 'SUBMITTED',
        submittedAt,
        version: current.version + 1,
        updatedAt: submittedAt,
      };
      records.set(keyOf(tenantId, requestId), next);
      return { ...next };
    },
  };
}

export function newRequestId(): string {
  return `req_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}
