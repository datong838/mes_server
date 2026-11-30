import { randomUUID } from 'node:crypto';

export type CaseAvailabilityStatus = 'AVAILABLE' | 'UNAVAILABLE';

export interface ChangeCaseAvailabilityRequest {
  caseId: string;
  availability: CaseAvailabilityStatus;
  reason?: string;
  requestId?: string;
}

export interface ChangeCaseAvailabilityResponse {
  caseId: string;
  availability: CaseAvailabilityStatus;
  previousAvailability: CaseAvailabilityStatus;
  changedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CASE_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface CaseRecord {
  caseId: string;
  availability: CaseAvailabilityStatus;
  updatedAt: string;
}

export interface IdempotencyRecord {
  requestId: string;
  fingerprint: string;
  response: ChangeCaseAvailabilityResponse;
}

export interface CaseAvailabilityRepo {
  findCase(caseId: string): Promise<CaseRecord | null>;
  updateAvailability(
    caseId: string,
    availability: CaseAvailabilityStatus,
    changedAt: string,
  ): Promise<CaseRecord>;
  findIdempotency(requestId: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryCaseAvailabilityRepo implements CaseAvailabilityRepo {
  private readonly cases = new Map<string, CaseRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed: CaseRecord[] = []) {
    for (const record of seed) {
      this.cases.set(record.caseId, { ...record });
    }
  }

  async findCase(caseId: string): Promise<CaseRecord | null> {
    const found = this.cases.get(caseId);
    return found ? { ...found } : null;
  }

  async updateAvailability(
    caseId: string,
    availability: CaseAvailabilityStatus,
    changedAt: string,
  ): Promise<CaseRecord> {
    const existing = this.cases.get(caseId);
    if (!existing) {
      throw new Error(`case ${caseId} not found during update`);
    }
    const updated: CaseRecord = { caseId, availability, updatedAt: changedAt };
    this.cases.set(caseId, updated);
    return { ...updated };
  }

  async findIdempotency(requestId: string): Promise<IdempotencyRecord | null> {
    const found = this.idempotency.get(requestId);
    return found ? { ...found, response: { ...found.response } } : null;
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.requestId, {
      ...record,
      response: { ...record.response },
    });
  }
}

const AVAILABILITY_VALUES: readonly CaseAvailabilityStatus[] = [
  'AVAILABLE',
  'UNAVAILABLE',
];

function isAvailabilityStatus(value: unknown): value is CaseAvailabilityStatus {
  return (
    typeof value === 'string' &&
    (AVAILABILITY_VALUES as readonly string[]).includes(value)
  );
}

function validateRequest(input: unknown): HandlerResult<ChangeCaseAvailabilityRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (typeof raw.caseId !== 'string' || raw.caseId.trim().length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'caseId is required and must be a non-empty string' },
    };
  }

  if (!isAvailabilityStatus(raw.availability)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `availability must be one of ${AVAILABILITY_VALUES.join(', ')}`,
      },
    };
  }

  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string when provided' },
    };
  }

  if (raw.requestId !== undefined && (typeof raw.requestId !== 'string' || raw.requestId.trim().length === 0)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string when provided' },
    };
  }

  const request: ChangeCaseAvailabilityRequest = {
    caseId: raw.caseId.trim(),
    availability: raw.availability,
  };
  if (typeof raw.reason === 'string') {
    request.reason = raw.reason;
  }
  if (typeof raw.requestId === 'string') {
    request.requestId = raw.requestId.trim();
  }
  return { ok: true, value: request };
}

function fingerprint(request: ChangeCaseAvailabilityRequest): string {
  return JSON.stringify({
    caseId: request.caseId,
    availability: request.availability,
    reason: request.reason ?? null,
  });
}

export interface ChangeCaseAvailabilityDeps {
  repo: CaseAvailabilityRepo;
  now?: () => Date;
  generateRequestId?: () => string;
}

export async function changeCaseAvailabilityService(
  request: ChangeCaseAvailabilityRequest,
  deps: ChangeCaseAvailabilityDeps,
): Promise<HandlerResult<ChangeCaseAvailabilityResponse>> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const generateRequestId = deps.generateRequestId ?? (() => randomUUID());

  const requestId = request.requestId ?? generateRequestId();
  const fp = fingerprint(request);

  const existingIdempotency = await repo.findIdempotency(requestId);
  if (existingIdempotency) {
    if (existingIdempotency.fingerprint !== fp) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'requestId already used with a different payload',
          details: { requestId },
        },
      };
    }
    return {
      ok: true,
      value: { ...existingIdempotency.response, idempotentReplay: true },
    };
  }

  const current = await repo.findCase(request.caseId);
  if (!current) {
    return {
      ok: false,
      error: {
        code: 'CASE_NOT_FOUND',
        message: `case ${request.caseId} not found`,
        details: { caseId: request.caseId },
      },
    };
  }

  const changedAt = now().toISOString();
  const updated = await repo.updateAvailability(request.caseId, request.availability, changedAt);

  const response: ChangeCaseAvailabilityResponse = {
    caseId: updated.caseId,
    availability: updated.availability,
    previousAvailability: current.availability,
    changedAt: updated.updatedAt,
    idempotentReplay: false,
  };

  await repo.saveIdempotency({ requestId, fingerprint: fp, response });

  return { ok: true, value: response };
}

export async function changeCaseAvailabilityHandler(
  input: unknown,
  deps: ChangeCaseAvailabilityDeps,
): Promise<HandlerResult<ChangeCaseAvailabilityResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await changeCaseAvailabilityService(validated.value, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}
