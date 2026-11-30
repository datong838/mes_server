import { randomUUID } from 'node:crypto';

/**
 * energy.allocation.releaseUnallocated
 *
 * Releases (unallocates) energy that was previously reserved/allocated but not
 * consumed, returning it to the unallocated pool for the given allocation scope.
 *
 * Layering (kept in a single file per task constraints):
 *  - handler: input validation + orchestration + error codes
 *  - service: business rules (idempotency, amount checks)
 *  - repo:    data access (in-memory store, swappable via dependency injection)
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ReleaseUnallocatedRequest = {
  /** Idempotency key supplied by the caller. */
  requestId: string;
  /** Allocation scope (e.g. site / feeder / region id). */
  scopeId: string;
  /** Amount of energy to release back to the unallocated pool. */
  amount: number;
  /** Unit of the amount; only 'kWh' supported for now. */
  unit: 'kWh';
  /** Optional free-form reason. */
  reason?: string;
};

export type ReleaseUnallocatedResponse = {
  requestId: string;
  scopeId: string;
  releasedAmount: number;
  unit: 'kWh';
  /** Remaining unallocated balance for the scope after the release. */
  unallocatedBalance: number;
  /** True when the request was a replay of an already-processed requestId. */
  idempotentReplay: boolean;
  processedAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SCOPE_NOT_FOUND'
  | 'INSUFFICIENT_ALLOCATED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

// ---------------------------------------------------------------------------
// Repo layer
// ---------------------------------------------------------------------------

export type ScopeRecord = {
  scopeId: string;
  /** Energy currently allocated (reserved) but not yet consumed. */
  allocated: number;
  /** Energy available in the unallocated pool. */
  unallocated: number;
};

export type IdempotencyRecord = {
  requestId: string;
  fingerprint: string;
  response: ReleaseUnallocatedResponse;
};

export interface AllocationRepo {
  getScope(scopeId: string): Promise<ScopeRecord | undefined>;
  saveScope(record: ScopeRecord): Promise<void>;
  getIdempotency(requestId: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryAllocationRepo implements AllocationRepo {
  private readonly scopes = new Map<string, ScopeRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed: ScopeRecord[] = []) {
    for (const s of seed) {
      this.scopes.set(s.scopeId, { ...s });
    }
  }

  async getScope(scopeId: string): Promise<ScopeRecord | undefined> {
    const found = this.scopes.get(scopeId);
    return found ? { ...found } : undefined;
  }

  async saveScope(record: ScopeRecord): Promise<void> {
    this.scopes.set(record.scopeId, { ...record });
  }

  async getIdempotency(requestId: string): Promise<IdempotencyRecord | undefined> {
    const found = this.idempotency.get(requestId);
    return found ? { ...found, response: { ...found.response } } : undefined;
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.requestId, {
      ...record,
      response: { ...record.response },
    });
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_AMOUNT = 1_000_000_000;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown):
  | { ok: true; value: ReleaseUnallocatedRequest }
  | { ok: false; code: ErrorCode; message: string } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.requestId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'requestId is required' };
  }
  if (!isNonEmptyString(raw.scopeId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'scopeId is required' };
  }
  if (typeof raw.amount !== 'number' || !Number.isFinite(raw.amount)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'amount must be a finite number' };
  }
  if (raw.amount <= 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'amount must be greater than 0' };
  }
  if (raw.amount > MAX_AMOUNT) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `amount must not exceed ${MAX_AMOUNT}` };
  }
  if (raw.unit !== 'kWh') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: "unit must be 'kWh'" };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason must be a string when provided' };
  }

  const value: ReleaseUnallocatedRequest = {
    requestId: raw.requestId.trim(),
    scopeId: raw.scopeId.trim(),
    amount: raw.amount,
    unit: 'kWh',
  };
  if (typeof raw.reason === 'string') {
    value.reason = raw.reason;
  }
  return { ok: true, value };
}

function fingerprint(req: ReleaseUnallocatedRequest): string {
  return JSON.stringify([req.scopeId, req.amount, req.unit, req.reason ?? null]);
}

// ---------------------------------------------------------------------------
// Service layer
// ---------------------------------------------------------------------------

export class ReleaseUnallocatedService {
  constructor(private readonly repo: AllocationRepo) {}

  async release(req: ReleaseUnallocatedRequest): Promise<HandlerResult<ReleaseUnallocatedResponse>> {
    const fp = fingerprint(req);

    const existing = await this.repo.getIdempotency(req.requestId);
    if (existing) {
      if (existing.fingerprint !== fp) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'requestId already used with different payload',
        };
      }
      return {
        ok: true,
        data: { ...existing.response, idempotentReplay: true },
      };
    }

    const scope = await this.repo.getScope(req.scopeId);
    if (!scope) {
      return { ok: false, code: 'SCOPE_NOT_FOUND', message: `scope ${req.scopeId} not found` };
    }

    if (scope.allocated < req.amount) {
      return {
        ok: false,
        code: 'INSUFFICIENT_ALLOCATED',
        message: `allocated (${scope.allocated}) is less than requested release (${req.amount})`,
      };
    }

    const updated: ScopeRecord = {
      scopeId: scope.scopeId,
      allocated: scope.allocated - req.amount,
      unallocated: scope.unallocated + req.amount,
    };
    await this.repo.saveScope(updated);

    const response: ReleaseUnallocatedResponse = {
      requestId: req.requestId,
      scopeId: req.scopeId,
      releasedAmount: req.amount,
      unit: req.unit,
      unallocatedBalance: updated.unallocated,
      idempotentReplay: false,
      processedAt: new Date().toISOString(),
    };

    await this.repo.saveIdempotency({
      requestId: req.requestId,
      fingerprint: fp,
      response,
    });

    return { ok: true, data: response };
  }
}

// ---------------------------------------------------------------------------
// Handler layer
// ---------------------------------------------------------------------------

export type HandlerDeps = {
  repo?: AllocationRepo;
};

export function createReleaseUnallocatedHandler(deps: HandlerDeps = {}) {
  const repo = deps.repo ?? new InMemoryAllocationRepo();
  const service = new ReleaseUnallocatedService(repo);

  return async function releaseUnallocatedHandler(
    input: unknown,
  ): Promise<HandlerResult<ReleaseUnallocatedResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.release(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

/** Default handler instance backed by an in-memory repo. */
export const releaseUnallocatedHandler = createReleaseUnallocatedHandler();

/** Convenience helper to generate a request id when the caller has none. */
export function newRequestId(): string {
  return randomUUID();
}
