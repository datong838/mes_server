import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: ApiError;
}

export interface BindAcceptanceProvenanceRequest {
  settlementId: string;
  acceptanceId: string;
  provenanceRef: string;
  boundBy: string;
  idempotencyKey: string;
  boundAt?: string;
}

export interface AcceptanceProvenanceRecord {
  id: string;
  settlementId: string;
  acceptanceId: string;
  provenanceRef: string;
  boundBy: string;
  boundAt: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface BindAcceptanceProvenanceResponse {
  record: AcceptanceProvenanceRecord;
  idempotentReplay: boolean;
}

export interface SettlementRow {
  id: string;
  status: string;
}

export interface AcceptanceRow {
  id: string;
  settlementId: string;
  status: string;
}

export interface ProvenanceRepo {
  findSettlementById(id: string): Promise<SettlementRow | null>;
  findAcceptanceById(id: string): Promise<AcceptanceRow | null>;
  findByIdempotencyKey(key: string): Promise<AcceptanceProvenanceRecord | null>;
  insertProvenance(record: AcceptanceProvenanceRecord): Promise<AcceptanceProvenanceRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: ProvenanceRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ApiErrorCode, message: string, details?: Record<string, unknown>): ApiResult<never> {
  const error: ApiError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function validate(input: unknown): { ok: true; value: BindAcceptanceProvenanceRequest } | { ok: false; error: ApiError } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const required: Array<keyof BindAcceptanceProvenanceRequest> = [
    'settlementId',
    'acceptanceId',
    'provenanceRef',
    'boundBy',
    'idempotencyKey',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `field '${field}' is required and must be a non-empty string`, details: { field } },
      };
    }
  }
  if (raw['boundAt'] !== undefined) {
    if (!isNonEmptyString(raw['boundAt']) || !ISO_DATE_RE.test(raw['boundAt'])) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: "field 'boundAt' must be an ISO-8601 UTC timestamp", details: { field: 'boundAt' } },
      };
    }
  }
  const value: BindAcceptanceProvenanceRequest = {
    settlementId: (raw['settlementId'] as string).trim(),
    acceptanceId: (raw['acceptanceId'] as string).trim(),
    provenanceRef: (raw['provenanceRef'] as string).trim(),
    boundBy: (raw['boundBy'] as string).trim(),
    idempotencyKey: (raw['idempotencyKey'] as string).trim(),
  };
  if (raw['boundAt'] !== undefined) {
    value.boundAt = raw['boundAt'] as string;
  }
  return { ok: true, value };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGen: IdGenerator = { next: () => randomUUID() };

export async function bindAcceptanceProvenance(
  input: unknown,
  deps: HandlerDeps,
): Promise<ApiResult<BindAcceptanceProvenanceResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return fail(validated.error.code, validated.error.message, validated.error.details);
  }
  const req = validated.value;
  const clock = deps.clock ?? defaultClock;
  const idGen = deps.idGen ?? defaultIdGen;

  try {
    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing !== null) {
      if (
        existing.settlementId !== req.settlementId ||
        existing.acceptanceId !== req.acceptanceId ||
        existing.provenanceRef !== req.provenanceRef
      ) {
        return fail('CONFLICT', 'idempotency key already used with different payload', {
          idempotencyKey: req.idempotencyKey,
        });
      }
      return { ok: true, data: { record: existing, idempotentReplay: true } };
    }

    const settlement = await deps.repo.findSettlementById(req.settlementId);
    if (settlement === null) {
      return fail('NOT_FOUND', 'settlement not found', { settlementId: req.settlementId });
    }
    if (settlement.status === 'closed' || settlement.status === 'cancelled') {
      return fail('CONFLICT', 'settlement is not open for provenance binding', {
        settlementId: req.settlementId,
        status: settlement.status,
      });
    }

    const acceptance = await deps.repo.findAcceptanceById(req.acceptanceId);
    if (acceptance === null) {
      return fail('NOT_FOUND', 'acceptance not found', { acceptanceId: req.acceptanceId });
    }
    if (acceptance.settlementId !== req.settlementId) {
      return fail('CONFLICT', 'acceptance does not belong to the given settlement', {
        acceptanceId: req.acceptanceId,
        settlementId: req.settlementId,
      });
    }
    if (acceptance.status !== 'accepted') {
      return fail('CONFLICT', 'acceptance is not in accepted state', {
        acceptanceId: req.acceptanceId,
        status: acceptance.status,
      });
    }

    const nowIso = clock.now().toISOString();
    const record: AcceptanceProvenanceRecord = {
      id: idGen.next(),
      settlementId: req.settlementId,
      acceptanceId: req.acceptanceId,
      provenanceRef: req.provenanceRef,
      boundBy: req.boundBy,
      boundAt: req.boundAt ?? nowIso,
      idempotencyKey: req.idempotencyKey,
      createdAt: nowIso,
    };
    const inserted = await deps.repo.insertProvenance(record);
    return { ok: true, data: { record: inserted, idempotentReplay: false } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL', message);
  }
}

export default bindAcceptanceProvenance;
