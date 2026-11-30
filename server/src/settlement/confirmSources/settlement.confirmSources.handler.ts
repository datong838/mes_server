import { randomUUID } from 'node:crypto';

export type SourceKind = 'bank' | 'gateway' | 'manual' | 'ledger';

export interface ConfirmSourceInput {
  sourceId: string;
  kind: SourceKind;
  amountCents: number;
  currency: string;
  occurredAt: string;
}

export interface ConfirmSourcesRequest {
  tenantId: string;
  settlementId: string;
  idempotencyKey: string;
  sources: ConfirmSourceInput[];
}

export interface ConfirmedSource {
  sourceId: string;
  kind: SourceKind;
  amountCents: number;
  currency: string;
  occurredAt: string;
  confirmedAt: string;
}

export interface ConfirmSourcesResponse {
  settlementId: string;
  confirmed: ConfirmedSource[];
  totalAmountCents: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SETTLEMENT_NOT_FOUND'
  | 'SOURCE_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface SettlementRecord {
  settlementId: string;
  tenantId: string;
  status: 'open' | 'closed';
}

export interface SourceRecord {
  tenantId: string;
  settlementId: string;
  sourceId: string;
  kind: SourceKind;
  amountCents: number;
  currency: string;
  occurredAt: string;
  confirmedAt: string;
}

export interface IdempotencyRecord {
  tenantId: string;
  idempotencyKey: string;
  requestHash: string;
  response: ConfirmSourcesResponse;
}

export interface SettlementRepo {
  findSettlement(tenantId: string, settlementId: string): Promise<SettlementRecord | null>;
  listSources(tenantId: string, settlementId: string): Promise<SourceRecord[]>;
  insertSources(records: SourceRecord[]): Promise<void>;
}

export interface IdempotencyRepo {
  find(tenantId: string, idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface HandlerDeps {
  settlementRepo: SettlementRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  newId?: () => string;
}

const SOURCE_KINDS: readonly SourceKind[] = ['bank', 'gateway', 'manual', 'ledger'];
const CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isSourceKind(v: unknown): v is SourceKind {
  return typeof v === 'string' && (SOURCE_KINDS as readonly string[]).includes(v);
}

function isIsoTimestamp(v: unknown): v is string {
  return typeof v === 'string' && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
}

function validateSource(raw: unknown, index: number): HandlerError | null {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: `sources[${index}] must be an object` };
  }
  const s = raw as Record<string, unknown>;
  if (!isNonEmptyString(s.sourceId)) {
    return { code: 'INVALID_ARGUMENT', message: `sources[${index}].sourceId is required` };
  }
  if (!isSourceKind(s.kind)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: `sources[${index}].kind must be one of ${SOURCE_KINDS.join(',')}`,
    };
  }
  if (typeof s.amountCents !== 'number' || !Number.isInteger(s.amountCents) || s.amountCents <= 0) {
    return {
      code: 'INVALID_ARGUMENT',
      message: `sources[${index}].amountCents must be a positive integer`,
    };
  }
  if (typeof s.currency !== 'string' || !CURRENCY_RE.test(s.currency)) {
    return { code: 'INVALID_ARGUMENT', message: `sources[${index}].currency must be ISO-4217` };
  }
  if (!isIsoTimestamp(s.occurredAt)) {
    return { code: 'INVALID_ARGUMENT', message: `sources[${index}].occurredAt must be ISO timestamp` };
  }
  return null;
}

function validateRequest(raw: unknown): HandlerError | null {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const r = raw as Record<string, unknown>;
  if (!isNonEmptyString(r.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(r.settlementId)) {
    return { code: 'INVALID_ARGUMENT', message: 'settlementId is required' };
  }
  if (!isNonEmptyString(r.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!Array.isArray(r.sources) || r.sources.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'sources must be a non-empty array' };
  }
  const seen = new Set<string>();
  for (let i = 0; i < r.sources.length; i += 1) {
    const err = validateSource(r.sources[i], i);
    if (err) return err;
    const item = r.sources[i] as Record<string, unknown>;
    const sourceId = item.sourceId as string;
    if (seen.has(sourceId)) {
      return { code: 'INVALID_ARGUMENT', message: `duplicate sourceId in request: ${sourceId}` };
    }
    seen.add(sourceId);
  }
  return null;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function hashRequest(req: ConfirmSourcesRequest): string {
  return stableStringify({
    tenantId: req.tenantId,
    settlementId: req.settlementId,
    sources: req.sources.map((s) => ({
      sourceId: s.sourceId,
      kind: s.kind,
      amountCents: s.amountCents,
      currency: s.currency,
      occurredAt: s.occurredAt,
    })),
  });
}

export async function confirmSources(
  rawRequest: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ConfirmSourcesResponse>> {
  const validationError = validateRequest(rawRequest);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  const request = rawRequest as ConfirmSourcesRequest;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  const requestHash = hashRequest(request);

  const existingIdem = await deps.idempotencyRepo.find(request.tenantId, request.idempotencyKey);
  if (existingIdem) {
    if (existingIdem.requestHash !== requestHash) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with different payload',
          details: { idempotencyKey: request.idempotencyKey },
        },
      };
    }
    return { ok: true, value: { ...existingIdem.response, idempotentReplay: true } };
  }

  const settlement = await deps.settlementRepo.findSettlement(request.tenantId, request.settlementId);
  if (!settlement) {
    return {
      ok: false,
      error: {
        code: 'SETTLEMENT_NOT_FOUND',
        message: `settlement ${request.settlementId} not found`,
        details: { settlementId: request.settlementId },
      },
    };
  }
  if (settlement.status === 'closed') {
    return {
      ok: false,
      error: {
        code: 'SOURCE_CONFLICT',
        message: `settlement ${request.settlementId} is closed`,
        details: { settlementId: request.settlementId },
      },
    };
  }

  const existingSources = await deps.settlementRepo.listSources(
    request.tenantId,
    request.settlementId,
  );
  const existingIds = new Set(existingSources.map((s) => s.sourceId));
  const conflicting = request.sources.filter((s) => existingIds.has(s.sourceId));
  if (conflicting.length > 0) {
    return {
      ok: false,
      error: {
        code: 'SOURCE_CONFLICT',
        message: 'some sources already confirmed for this settlement',
        details: { sourceIds: conflicting.map((s) => s.sourceId) },
      },
    };
  }

  const confirmedAt = now().toISOString();
  const records: SourceRecord[] = request.sources.map((s) => ({
    tenantId: request.tenantId,
    settlementId: request.settlementId,
    sourceId: s.sourceId,
    kind: s.kind,
    amountCents: s.amountCents,
    currency: s.currency,
    occurredAt: s.occurredAt,
    confirmedAt,
  }));

  await deps.settlementRepo.insertSources(records);

  const confirmed: ConfirmedSource[] = records.map((r) => ({
    sourceId: r.sourceId,
    kind: r.kind,
    amountCents: r.amountCents,
    currency: r.currency,
    occurredAt: r.occurredAt,
    confirmedAt: r.confirmedAt,
  }));

  const totalAmountCents = confirmed.reduce((acc, c) => acc + c.amountCents, 0);

  const response: ConfirmSourcesResponse = {
    settlementId: request.settlementId,
    confirmed,
    totalAmountCents,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.save({
    tenantId: request.tenantId,
    idempotencyKey: request.idempotencyKey,
    requestHash,
    response,
  });

  void newId;

  return { ok: true, value: response };
}

export default confirmSources;
