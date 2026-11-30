import { describe, expect, it } from 'vitest';
import {
  applyVerifiedDecision,
  validateRequest,
  type AuditRepo,
  type ConfirmationRecord,
  type ConfirmationRepo,
  type Deps,
  type IdempotencyRecord,
  type IdempotencyRepo,
} from './customerConfirmation.applyVerifiedDecision.handler.js';

interface Harness {
  readonly deps: Deps;
  readonly confirmations: Map<string, ConfirmationRecord>;
  readonly idem: Map<string, IdempotencyRecord>;
  readonly audits: Array<Record<string, unknown>>;
}

function makeHarness(seed: ConfirmationRecord[]): Harness {
  const confirmations = new Map<string, ConfirmationRecord>();
  const idem = new Map<string, IdempotencyRecord>();
  const audits: Array<Record<string, unknown>> = [];
  const ckey = (t: string, id: string): string => `${t}::${id}`;
  const ikey = (t: string, id: string): string => `${t}::${id}`;

  for (const r of seed) confirmations.set(ckey(r.tenantId, r.confirmationId), r);

  const confirmationRepo: ConfirmationRepo = {
    async findById(tenantId, confirmationId) {
      return confirmations.get(ckey(tenantId, confirmationId)) ?? null;
    },
    async applyDecision(tenantId, confirmationId, decision, decidedAt, auditId) {
      const current = confirmations.get(ckey(tenantId, confirmationId));
      if (!current) throw new Error('missing confirmation');
      const next: ConfirmationRecord = {
        ...current,
        status: decision === 'CONFIRM' ? 'CONFIRMED' : 'REJECTED',
        decision,
        decidedAt,
        auditId,
      };
      confirmations.set(ckey(tenantId, confirmationId), next);
      return next;
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async find(tenantId, idempotencyKey) {
      return idem.get(ikey(tenantId, idempotencyKey)) ?? null;
    },
    async save(record) {
      idem.set(ikey(record.tenantId, record.idempotencyKey), record);
    },
  };

  const auditRepo: AuditRepo = {
    async append(entry) {
      audits.push(entry as unknown as Record<string, unknown>);
    },
  };

  let seq = 0;
  const deps: Deps = {
    confirmations: confirmationRepo,
    idempotency: idempotencyRepo,
    audit: auditRepo,
    clock: { now: () => '2024-05-01T10:00:00.000Z' },
    newId: () => {
      seq += 1;
      return `audit-${seq}`;
    },
  };

  return { deps, confirmations, idem, audits };
}

function pendingRecord(): ConfirmationRecord {
  return {
    confirmationId: 'cf-1',
    tenantId: 'tenant-a',
    status: 'PENDING',
    decision: null,
    decidedAt: null,
    auditId: null,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-a',
    confirmationId: 'cf-1',
    decision: 'CONFIRM',
    verifiedBy: 'user-7',
    verifiedAt: '2024-05-01T09:59:00.000Z',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('customerConfirmation.applyVerifiedDecision', () => {
  it('applies a verified decision on the happy path', async () => {
    const h = makeHarness([pendingRecord()]);
    const result = await applyVerifiedDecision(validRequest(), h.deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('APPLIED');
    expect(result.value.decision).toBe('CONFIRM');
    expect(result.value.confirmationId).toBe('cf-1');
    expect(result.value.auditId).toBe('audit-1');

    const stored = h.confirmations.get('tenant-a::cf-1');
    expect(stored?.status).toBe('CONFIRMED');
    expect(h.audits).toHaveLength(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const h = makeHarness([pendingRecord()]);
    const result = await applyVerifiedDecision(
      validRequest({ decision: 'MAYBE', idempotencyKey: '' }),
      h.deps,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(h.audits).toHaveLength(0);

    const direct = validateRequest(null);
    expect('ok' in direct && direct.ok === false).toBe(true);
  });

  it('replays the same idempotency key without double-applying', async () => {
    const h = makeHarness([pendingRecord()]);
    const first = await applyVerifiedDecision(validRequest(), h.deps);
    const second = await applyVerifiedDecision(validRequest(), h.deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.status).toBe('APPLIED');
    expect(second.value.status).toBe('REPLAYED');
    expect(second.value.auditId).toBe(first.value.auditId);
    expect(h.audits).toHaveLength(1);
  });

  it('detects idempotency key reuse with a different payload', async () => {
    const h = makeHarness([pendingRecord()]);
    await applyVerifiedDecision(validRequest(), h.deps);
    const conflict = await applyVerifiedDecision(validRequest({ decision: 'REJECT' }), h.deps);

    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns CONFIRMATION_NOT_FOUND for unknown confirmation', async () => {
    const h = makeHarness([]);
    const result = await applyVerifiedDecision(validRequest(), h.deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFIRMATION_NOT_FOUND');
  });

  it('returns CONFIRMATION_ALREADY_DECIDED when status is not PENDING', async () => {
    const decided: ConfirmationRecord = {
      ...pendingRecord(),
      status: 'CONFIRMED',
      decision: 'CONFIRM',
      decidedAt: '2024-04-30T00:00:00.000Z',
      auditId: 'audit-old',
    };
    const h = makeHarness([decided]);
    const result = await applyVerifiedDecision(validRequest(), h.deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFIRMATION_ALREADY_DECIDED');
  });
});
