import { randomUUID } from 'node:crypto';

/**
 * T-I5-billing: usage recorder for AI model calls.
 *
 * Consumes usage events emitted by T-I3-orchestration (model / input / cached /
 * output tokens) and records them against a tenant quota. Pure in-memory
 * implementation with an injectable repo so it can be backed by PG (T-S4-pg)
 * without changing the public surface.
 */

export type UsageEvent = {
  tenantId: string;
  model: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Optional client-supplied idempotency key. */
  eventId?: string;
  /** Optional ISO timestamp; defaults to now. */
  occurredAt?: string;
};

export type UsageRecord = {
  id: string;
  tenantId: string;
  model: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  occurredAt: string;
};

export type QuotaState = {
  tenantId: string;
  /** Hard token ceiling for the billing period. */
  limitTokens: number;
  usedTokens: number;
  remainingTokens: number;
  exceeded: boolean;
};

export type RecordUsageResult = {
  record: UsageRecord;
  quota: QuotaState;
  /** True when this call was a replay of an already-recorded event. */
  duplicate: boolean;
};

export type BillingErrorCode =
  | 'INVALID_TENANT'
  | 'INVALID_MODEL'
  | 'INVALID_TOKENS'
  | 'QUOTA_EXCEEDED'
  | 'REPO_FAILURE';

export type BillingError = {
  code: BillingErrorCode;
  message: string;
};

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: BillingError };

/** Generic guard: input type is generic so it narrows any union. */
export function isBillingError<T>(v: T | BillingError): v is BillingError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

/** Persistence port. Implemented in-memory here; PG-backed in production. */
export interface UsageRepo {
  findByEventId(tenantId: string, eventId: string): Promise<UsageRecord | null>;
  insert(record: UsageRecord, eventId: string): Promise<void>;
  sumTokens(tenantId: string): Promise<number>;
  getLimit(tenantId: string): Promise<number>;
}

export type UsageRecorderDeps = {
  repo?: UsageRepo;
  newId?: () => string;
  now?: () => Date;
  defaultLimitTokens?: number;
};

const DEFAULT_LIMIT_TOKENS = 1_000_000;

export class InMemoryUsageRepo implements UsageRepo {
  private readonly records: UsageRecord[] = [];
  private readonly eventIndex = new Map<string, UsageRecord>();
  private readonly limits = new Map<string, number>();

  constructor(private readonly defaultLimit: number = DEFAULT_LIMIT_TOKENS) {}

  setLimit(tenantId: string, limitTokens: number): void {
    this.limits.set(tenantId, limitTokens);
  }

  async findByEventId(tenantId: string, eventId: string): Promise<UsageRecord | null> {
    return this.eventIndex.get(`${tenantId}:${eventId}`) ?? null;
  }

  async insert(record: UsageRecord, eventId: string): Promise<void> {
    this.records.push(record);
    this.eventIndex.set(`${record.tenantId}:${eventId}`, record);
  }

  async sumTokens(tenantId: string): Promise<number> {
    let total = 0;
    for (const r of this.records) {
      if (r.tenantId === tenantId) total += r.totalTokens;
    }
    return total;
  }

  async getLimit(tenantId: string): Promise<number> {
    return this.limits.get(tenantId) ?? this.defaultLimit;
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function validateEvent(event: UsageEvent): BillingError | null {
  if (event == null || typeof event !== 'object') {
    return { code: 'INVALID_TENANT', message: 'usage event must be an object' };
  }
  if (!isNonEmptyString(event.tenantId)) {
    return { code: 'INVALID_TENANT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(event.model)) {
    return { code: 'INVALID_MODEL', message: 'model is required' };
  }
  if (
    !isNonNegativeInt(event.inputTokens) ||
    !isNonNegativeInt(event.cachedTokens) ||
    !isNonNegativeInt(event.outputTokens)
  ) {
    return { code: 'INVALID_TOKENS', message: 'token counts must be non-negative integers' };
  }
  if (event.cachedTokens > event.inputTokens) {
    return { code: 'INVALID_TOKENS', message: 'cachedTokens cannot exceed inputTokens' };
  }
  return null;
}

export class UsageRecorder {
  private readonly repo: UsageRepo;
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(deps: UsageRecorderDeps = {}) {
    const defaultLimit = deps.defaultLimitTokens ?? DEFAULT_LIMIT_TOKENS;
    this.repo = deps.repo ?? new InMemoryUsageRepo(defaultLimit);
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  async record(event: UsageEvent): Promise<HandlerResult<RecordUsageResult>> {
    const invalid = validateEvent(event);
    if (invalid !== null) {
      return { ok: false, error: invalid };
    }

    const eventId = isNonEmptyString(event.eventId) ? event.eventId : this.newId();

    try {
      const existing = await this.repo.findByEventId(event.tenantId, eventId);
      if (existing !== null) {
        const quota = await this.buildQuota(event.tenantId);
        return { ok: true, data: { record: existing, quota, duplicate: true } };
      }

      const totalTokens = event.inputTokens + event.outputTokens;
      const occurredAt = isNonEmptyString(event.occurredAt)
        ? event.occurredAt
        : this.now().toISOString();

      const record: UsageRecord = {
        id: this.newId(),
        tenantId: event.tenantId,
        model: event.model,
        inputTokens: event.inputTokens,
        cachedTokens: event.cachedTokens,
        outputTokens: event.outputTokens,
        totalTokens,
        occurredAt,
      };

      const limit = await this.repo.getLimit(event.tenantId);
      const usedBefore = await this.repo.sumTokens(event.tenantId);
      if (usedBefore + totalTokens > limit) {
        return {
          ok: false,
          error: {
            code: 'QUOTA_EXCEEDED',
            message: `quota exceeded: used ${usedBefore} + ${totalTokens} > limit ${limit}`,
          },
        };
      }

      await this.repo.insert(record, eventId);
      const quota = await this.buildQuota(event.tenantId);
      return { ok: true, data: { record, quota, duplicate: false } };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown repo failure';
      return { ok: false, error: { code: 'REPO_FAILURE', message } };
    }
  }

  async getQuota(tenantId: string): Promise<HandlerResult<QuotaState>> {
    if (!isNonEmptyString(tenantId)) {
      return { ok: false, error: { code: 'INVALID_TENANT', message: 'tenantId is required' } };
    }
    try {
      const quota = await this.buildQuota(tenantId);
      return { ok: true, data: quota };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown repo failure';
      return { ok: false, error: { code: 'REPO_FAILURE', message } };
    }
  }

  private async buildQuota(tenantId: string): Promise<QuotaState> {
    const limitTokens = await this.repo.getLimit(tenantId);
    const usedTokens = await this.repo.sumTokens(tenantId);
    const remainingTokens = Math.max(0, limitTokens - usedTokens);
    return {
      tenantId,
      limitTokens,
      usedTokens,
      remainingTokens,
      exceeded: usedTokens >= limitTokens,
    };
  }
}

export function createUsageRecorder(deps: UsageRecorderDeps = {}): UsageRecorder {
  return new UsageRecorder(deps);
}
