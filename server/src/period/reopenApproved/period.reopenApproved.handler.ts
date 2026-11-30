import { randomUUID } from 'node:crypto';

/**
 * period.reopenApproved
 *
 * Reopens an accounting period that was previously approved/closed.
 * Layered inside this file: handler (validation + orchestration),
 * service (business rules), repo (data access).
 */

export type PeriodStatus = 'OPEN' | 'CLOSED' | 'APPROVED' | 'REOPENED';

export interface PeriodRecord {
  periodId: string;
  tenantId: string;
  fiscalYear: number;
  fiscalPeriod: number;
  status: PeriodStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  reopenedBy: string | null;
  reopenedAt: string | null;
  reopenReason: string | null;
  version: number;
}

export interface ReopenApprovedRequest {
  tenantId: string;
  periodId: string;
  reason: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface ReopenApprovedResponse {
  periodId: string;
  tenantId: string;
  status: PeriodStatus;
  reopenedBy: string;
  reopenedAt: string;
  reopenReason: string;
  version: number;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PERIOD_NOT_FOUND'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/* ------------------------------------------------------------------ */
/* Repo layer                                                          */
/* ------------------------------------------------------------------ */

export interface PeriodRepo {
  findById(tenantId: string, periodId: string): Promise<PeriodRecord | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReopenApprovedResponse | null>;
  saveReopen(
    record: PeriodRecord,
    idempotencyKey: string,
  ): Promise<ReopenApprovedResponse>;
}

export class InMemoryPeriodRepo implements PeriodRepo {
  private readonly periods = new Map<string, PeriodRecord>();
  private readonly idempotency = new Map<string, ReopenApprovedResponse>();

  constructor(seed: PeriodRecord[] = []) {
    for (const p of seed) {
      this.periods.set(this.key(p.tenantId, p.periodId), { ...p });
    }
  }

  private key(tenantId: string, periodId: string): string {
    return `${tenantId}::${periodId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findById(
    tenantId: string,
    periodId: string,
  ): Promise<PeriodRecord | null> {
    const found = this.periods.get(this.key(tenantId, periodId));
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReopenApprovedResponse | null> {
    const found = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    return found ? { ...found } : null;
  }

  async saveReopen(
    record: PeriodRecord,
    idempotencyKey: string,
  ): Promise<ReopenApprovedResponse> {
    this.periods.set(this.key(record.tenantId, record.periodId), { ...record });
    const response: ReopenApprovedResponse = {
      periodId: record.periodId,
      tenantId: record.tenantId,
      status: record.status,
      reopenedBy: record.reopenedBy as string,
      reopenedAt: record.reopenedAt as string,
      reopenReason: record.reopenReason as string,
      version: record.version,
      idempotencyKey,
    };
    this.idempotency.set(this.idemKey(record.tenantId, idempotencyKey), {
      ...response,
    });
    return { ...response };
  }
}

/* ------------------------------------------------------------------ */
/* Service layer                                                       */
/* ------------------------------------------------------------------ */

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class ReopenApprovedService {
  constructor(
    private readonly repo: PeriodRepo,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(
    req: ReopenApprovedRequest,
  ): Promise<HandlerResult<ReopenApprovedResponse>> {
    const existing = await this.repo.findByIdempotencyKey(
      req.tenantId,
      req.idempotencyKey,
    );
    if (existing) {
      return { ok: true, data: existing };
    }

    const period = await this.repo.findById(req.tenantId, req.periodId);
    if (!period) {
      return {
        ok: false,
        error: {
          code: 'PERIOD_NOT_FOUND',
          message: `period ${req.periodId} not found for tenant ${req.tenantId}`,
        },
      };
    }

    if (period.status !== 'APPROVED' && period.status !== 'CLOSED') {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: `period ${req.periodId} cannot be reopened from status ${period.status}`,
          details: { status: period.status },
        },
      };
    }

    const nowIso = this.clock.now().toISOString();
    const updated: PeriodRecord = {
      ...period,
      status: 'REOPENED',
      reopenedBy: req.operatorId,
      reopenedAt: nowIso,
      reopenReason: req.reason,
      version: period.version + 1,
    };

    const saved = await this.repo.saveReopen(updated, req.idempotencyKey);
    return { ok: true, data: saved };
  }
}

/* ------------------------------------------------------------------ */
/* Handler layer                                                       */
/* ------------------------------------------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(
  input: unknown,
): { ok: true; value: ReopenApprovedRequest } | { ok: false; error: HandlerError } {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of [
    'tenantId',
    'periodId',
    'reason',
    'operatorId',
    'idempotencyKey',
  ]) {
    if (!isNonEmptyString(raw[field])) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `missing or invalid fields: ${missing.join(', ')}`,
        details: { fields: missing },
      },
    };
  }
  const reason = (raw.reason as string).trim();
  if (reason.length > 500) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'reason must be at most 500 characters',
        details: { length: reason.length },
      },
    };
  }
  return {
    ok: true,
    value: {
      tenantId: (raw.tenantId as string).trim(),
      periodId: (raw.periodId as string).trim(),
      reason,
      operatorId: (raw.operatorId as string).trim(),
      idempotencyKey: (raw.idempotencyKey as string).trim(),
    },
  };
}

export interface HandlerDeps {
  repo?: PeriodRepo;
  clock?: Clock;
}

export function createReopenApprovedHandler(deps: HandlerDeps = {}) {
  const repo = deps.repo ?? new InMemoryPeriodRepo();
  const service = new ReopenApprovedService(repo, deps.clock ?? systemClock);

  return async function reopenApproved(
    input: unknown,
  ): Promise<HandlerResult<ReopenApprovedResponse>> {
    const validated = validate(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.execute(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}

export const reopenApproved = createReopenApprovedHandler();

export function newRequestId(): string {
  return randomUUID();
}
