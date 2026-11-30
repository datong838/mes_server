import { randomUUID } from 'node:crypto';

export type DecisionKind = 'CONFIRM' | 'REJECT';

export interface ApplyVerifiedDecisionRequest {
  readonly tenantId: string;
  readonly confirmationId: string;
  readonly decision: DecisionKind;
  readonly verifiedBy: string;
  readonly verifiedAt: string;
  readonly idempotencyKey: string;
  readonly reason?: string;
}

export interface ApplyVerifiedDecisionResponse {
  readonly confirmationId: string;
  readonly tenantId: string;
  readonly decision: DecisionKind;
  readonly status: 'APPLIED' | 'REPLAYED';
  readonly appliedAt: string;
  readonly auditId: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CONFIRMATION_NOT_FOUND'
  | 'CONFIRMATION_ALREADY_DECIDED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult =
  | { readonly ok: true; readonly value: ApplyVerifiedDecisionResponse }
  | { readonly ok: false; readonly error: HandlerError };

export interface ConfirmationRecord {
  readonly confirmationId: string;
  readonly tenantId: string;
  readonly status: 'PENDING' | 'CONFIRMED' | 'REJECTED';
  readonly decision: DecisionKind | null;
  readonly decidedAt: string | null;
  readonly auditId: string | null;
}

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly confirmationId: string;
  readonly requestFingerprint: string;
  readonly response: ApplyVerifiedDecisionResponse;
}

export interface ConfirmationRepo {
  findById(tenantId: string, confirmationId: string): Promise<ConfirmationRecord | null>;
  applyDecision(
    tenantId: string,
    confirmationId: string,
    decision: DecisionKind,
    decidedAt: string,
    auditId: string,
  ): Promise<ConfirmationRecord>;
}

export interface IdempotencyRepo {
  find(tenantId: string, idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface AuditRepo {
  append(entry: {
    readonly auditId: string;
    readonly tenantId: string;
    readonly confirmationId: string;
    readonly action: string;
    readonly actor: string;
    readonly at: string;
    readonly payload: Record<string, unknown>;
  }): Promise<void>;
}

export interface Clock {
  now(): string;
}

export interface Deps {
  readonly confirmations: ConfirmationRepo;
  readonly idempotency: IdempotencyRepo;
  readonly audit: AuditRepo;
  readonly clock: Clock;
  readonly newId: () => string;
}

const DECISIONS: readonly DecisionKind[] = ['CONFIRM', 'REJECT'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) return false;
  const t = Date.parse(v);
  return Number.isFinite(t);
}

export function validateRequest(input: unknown): HandlerResult | ApplyVerifiedDecisionRequest {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const problems: string[] = [];

  if (!isNonEmptyString(raw.tenantId)) problems.push('tenantId is required');
  if (!isNonEmptyString(raw.confirmationId)) problems.push('confirmationId is required');
  if (typeof raw.decision !== 'string' || !DECISIONS.includes(raw.decision as DecisionKind)) {
    problems.push('decision must be one of CONFIRM|REJECT');
  }
  if (!isNonEmptyString(raw.verifiedBy)) problems.push('verifiedBy is required');
  if (!isIsoTimestamp(raw.verifiedAt)) problems.push('verifiedAt must be an ISO timestamp');
  if (!isNonEmptyString(raw.idempotencyKey)) problems.push('idempotencyKey is required');
  if (raw.reason !== undefined && typeof raw.reason !== 'string') problems.push('reason must be a string');

  if (problems.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'invalid request', details: { problems } },
    };
  }

  return {
    tenantId: raw.tenantId as string,
    confirmationId: raw.confirmationId as string,
    decision: raw.decision as DecisionKind,
    verifiedBy: raw.verifiedBy as string,
    verifiedAt: raw.verifiedAt as string,
    idempotencyKey: raw.idempotencyKey as string,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

function fingerprint(req: ApplyVerifiedDecisionRequest): string {
  return [req.tenantId, req.confirmationId, req.decision, req.verifiedBy, req.verifiedAt, req.reason ?? ''].join('|');
}

export async function applyVerifiedDecision(input: unknown, deps: Deps): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if ('ok' in validated) return validated;
  const req = validated;

  try {
    const existing = await deps.idempotency.find(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint(req)) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: { ...existing.response, status: 'REPLAYED' } };
    }

    const record = await deps.confirmations.findById(req.tenantId, req.confirmationId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'CONFIRMATION_NOT_FOUND',
          message: 'confirmation not found',
          details: { confirmationId: req.confirmationId },
        },
      };
    }
    if (record.status !== 'PENDING') {
      return {
        ok: false,
        error: {
          code: 'CONFIRMATION_ALREADY_DECIDED',
          message: 'confirmation already decided',
          details: { confirmationId: req.confirmationId, status: record.status },
        },
      };
    }

    const appliedAt = deps.clock.now();
    const auditId = deps.newId();
    const updated = await deps.confirmations.applyDecision(
      req.tenantId,
      req.confirmationId,
      req.decision,
      appliedAt,
      auditId,
    );

    await deps.audit.append({
      auditId,
      tenantId: req.tenantId,
      confirmationId: req.confirmationId,
      action: 'customerConfirmation.applyVerifiedDecision',
      actor: req.verifiedBy,
      at: appliedAt,
      payload: { decision: req.decision, verifiedAt: req.verifiedAt, reason: req.reason ?? null },
    });

    const response: ApplyVerifiedDecisionResponse = {
      confirmationId: updated.confirmationId,
      tenantId: updated.tenantId,
      decision: req.decision,
      status: 'APPLIED',
      appliedAt,
      auditId,
    };

    await deps.idempotency.save({
      idempotencyKey: req.idempotencyKey,
      tenantId: req.tenantId,
      confirmationId: req.confirmationId,
      requestFingerprint: fingerprint(req),
      response,
    });

    return { ok: true, value: response };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'unexpected error',
      },
    };
  }
}

export function createDefaultDeps(): Deps {
  const confirmations = new Map<string, ConfirmationRecord>();
  const idem = new Map<string, IdempotencyRecord>();
  const key = (tenantId: string, id: string): string => `${tenantId}::${id}`;

  return {
    confirmations: {
      async findById(tenantId, confirmationId) {
        return confirmations.get(key(tenantId, confirmationId)) ?? null;
      },
      async applyDecision(tenantId, confirmationId, decision, decidedAt, auditId) {
        const current = confirmations.get(key(tenantId, confirmationId));
        if (!current) throw new Error('confirmation vanished');
        const next: ConfirmationRecord = {
          ...current,
          status: decision === 'CONFIRM' ? 'CONFIRMED' : 'REJECTED',
          decision,
          decidedAt,
          auditId,
        };
        confirmations.set(key(tenantId, confirmationId), next);
        return next;
      },
    },
    idempotency: {
      async find(tenantId, idempotencyKey) {
        return idem.get(key(tenantId, idempotencyKey)) ?? null;
      },
      async save(record) {
        idem.set(key(record.tenantId, record.idempotencyKey), record);
      },
    },
    audit: {
      async append() {
        return;
      },
    },
    clock: { now: () => new Date().toISOString() },
    newId: () => randomUUID(),
  };
}

export function seedConfirmation(deps: Deps, record: ConfirmationRecord): void {
  const repo = deps.confirmations as unknown as { seed?: (r: ConfirmationRecord) => void };
  if (typeof repo.seed === 'function') {
    repo.seed(record);
    return;
  }
  throw new Error('seedConfirmation requires a repo exposing seed()');
}
