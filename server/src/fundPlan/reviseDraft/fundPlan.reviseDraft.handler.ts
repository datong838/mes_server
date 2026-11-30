import { randomUUID } from 'node:crypto';

export type FundPlanStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';

export interface FundPlanDraftRecord {
  planId: string;
  tenantId: string;
  title: string;
  amountCents: number;
  currency: string;
  status: FundPlanStatus;
  revision: number;
  remark: string | null;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  tenantId: string;
  planId: string;
  expectedRevision: number;
  title?: string;
  amountCents?: number;
  currency?: string;
  remark?: string | null;
  requestId?: string;
}

export interface ReviseDraftResponse {
  planId: string;
  revision: number;
  status: FundPlanStatus;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_REVISION'
  | 'INVALID_STATE'
  | 'DUPLICATE_REQUEST';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface FundPlanRepo {
  findById(tenantId: string, planId: string): Promise<FundPlanDraftRecord | null>;
  updateDraft(
    tenantId: string,
    planId: string,
    expectedRevision: number,
    patch: Partial<Pick<FundPlanDraftRecord, 'title' | 'amountCents' | 'currency' | 'remark'>>,
    updatedAt: string,
  ): Promise<FundPlanDraftRecord | null>;
}

export interface IdempotencyStore {
  get(tenantId: string, requestId: string): Promise<ReviseDraftResponse | null>;
  put(tenantId: string, requestId: string, response: ReviseDraftResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: FundPlanRepo;
  idempotency: IdempotencyStore;
  clock?: Clock;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_TITLE_LEN = 200;
const MAX_REMARK_LEN = 2000;
const MAX_AMOUNT_CENTS = 1_000_000_000_000;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

export function validateReviseDraftRequest(
  raw: unknown,
): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const { tenantId, planId, expectedRevision, title, amountCents, currency, remark, requestId } = raw;

  if (!isNonEmptyString(tenantId)) {
    return fail('INVALID_ARGUMENT', 'tenantId is required', { field: 'tenantId' });
  }
  if (!isNonEmptyString(planId)) {
    return fail('INVALID_ARGUMENT', 'planId is required', { field: 'planId' });
  }
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
    return fail('INVALID_ARGUMENT', 'expectedRevision must be a positive integer', { field: 'expectedRevision' });
  }

  const patch: ReviseDraftRequest = {
    tenantId: tenantId.trim(),
    planId: planId.trim(),
    expectedRevision,
  };

  let hasField = false;

  if (title !== undefined) {
    if (typeof title !== 'string' || title.trim().length === 0 || title.length > MAX_TITLE_LEN) {
      return fail('INVALID_ARGUMENT', `title must be a non-empty string of at most ${MAX_TITLE_LEN} chars`, { field: 'title' });
    }
    patch.title = title.trim();
    hasField = true;
  }

  if (amountCents !== undefined) {
    if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) {
      return fail('INVALID_ARGUMENT', 'amountCents must be a positive integer within bounds', { field: 'amountCents' });
    }
    patch.amountCents = amountCents;
    hasField = true;
  }

  if (currency !== undefined) {
    if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) {
      return fail('INVALID_ARGUMENT', 'currency must be a 3-letter uppercase ISO code', { field: 'currency' });
    }
    patch.currency = currency;
    hasField = true;
  }

  if (remark !== undefined) {
    if (remark !== null && (typeof remark !== 'string' || remark.length > MAX_REMARK_LEN)) {
      return fail('INVALID_ARGUMENT', `remark must be null or a string of at most ${MAX_REMARK_LEN} chars`, { field: 'remark' });
    }
    patch.remark = remark === null ? null : remark.trim();
    hasField = true;
  }

  if (!hasField) {
    return fail('INVALID_ARGUMENT', 'at least one of title, amountCents, currency, remark must be provided');
  }

  if (requestId !== undefined) {
    if (!isNonEmptyString(requestId)) {
      return fail('INVALID_ARGUMENT', 'requestId must be a non-empty string when provided', { field: 'requestId' });
    }
    patch.requestId = requestId.trim();
  }

  return { ok: true, value: patch };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const clock: Clock = deps.clock ?? { now: () => new Date() };

  return async function reviseDraft(raw: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateReviseDraftRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    if (req.requestId) {
      const cached = await deps.idempotency.get(req.tenantId, req.requestId);
      if (cached) {
        return { ok: true, value: cached };
      }
    }

    const existing = await deps.repo.findById(req.tenantId, req.planId);
    if (!existing) {
      return fail('NOT_FOUND', 'fund plan draft not found', { planId: req.planId });
    }
    if (existing.status !== 'DRAFT') {
      return fail('INVALID_STATE', 'only DRAFT fund plans can be revised', { status: existing.status });
    }
    if (existing.revision !== req.expectedRevision) {
      return fail('CONFLICT_REVISION', 'revision mismatch, reload and retry', {
        expectedRevision: req.expectedRevision,
        actualRevision: existing.revision,
      });
    }

    const patch: Partial<Pick<FundPlanDraftRecord, 'title' | 'amountCents' | 'currency' | 'remark'>> = {};
    if (req.title !== undefined) patch.title = req.title;
    if (req.amountCents !== undefined) patch.amountCents = req.amountCents;
    if (req.currency !== undefined) patch.currency = req.currency;
    if (req.remark !== undefined) patch.remark = req.remark;

    const updatedAt = clock.now().toISOString();
    const updated = await deps.repo.updateDraft(
      req.tenantId,
      req.planId,
      req.expectedRevision,
      patch,
      updatedAt,
    );
    if (!updated) {
      return fail('CONFLICT_REVISION', 'concurrent modification detected, reload and retry', {
        expectedRevision: req.expectedRevision,
      });
    }

    const response: ReviseDraftResponse = {
      planId: updated.planId,
      revision: updated.revision,
      status: updated.status,
      updatedAt: updated.updatedAt,
    };

    if (req.requestId) {
      await deps.idempotency.put(req.tenantId, req.requestId, response);
    }

    return { ok: true, value: response };
  };
}

export class InMemoryFundPlanRepo implements FundPlanRepo {
  private readonly rows = new Map<string, FundPlanDraftRecord>();

  private key(tenantId: string, planId: string): string {
    return `${tenantId}::${planId}`;
  }

  seed(record: FundPlanDraftRecord): void {
    this.rows.set(this.key(record.tenantId, record.planId), { ...record });
  }

  async findById(tenantId: string, planId: string): Promise<FundPlanDraftRecord | null> {
    const row = this.rows.get(this.key(tenantId, planId));
    return row ? { ...row } : null;
  }

  async updateDraft(
    tenantId: string,
    planId: string,
    expectedRevision: number,
    patch: Partial<Pick<FundPlanDraftRecord, 'title' | 'amountCents' | 'currency' | 'remark'>>,
    updatedAt: string,
  ): Promise<FundPlanDraftRecord | null> {
    const k = this.key(tenantId, planId);
    const row = this.rows.get(k);
    if (!row || row.revision !== expectedRevision || row.status !== 'DRAFT') {
      return null;
    }
    const next: FundPlanDraftRecord = {
      ...row,
      ...patch,
      revision: row.revision + 1,
      updatedAt,
    };
    this.rows.set(k, next);
    return { ...next };
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, ReviseDraftResponse>();

  private key(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async get(tenantId: string, requestId: string): Promise<ReviseDraftResponse | null> {
    const v = this.store.get(this.key(tenantId, requestId));
    return v ? { ...v } : null;
  }

  async put(tenantId: string, requestId: string, response: ReviseDraftResponse): Promise<void> {
    this.store.set(this.key(tenantId, requestId), { ...response });
  }
}

export function newPlanId(): string {
  return randomUUID();
}
