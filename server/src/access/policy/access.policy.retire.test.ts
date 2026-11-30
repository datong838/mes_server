import { describe, expect, it } from 'vitest';
import {
  createRetirePolicyHandler,
  type Clock,
  type HandlerDeps,
  type PolicyRecord,
  type PolicyRepo,
  type ReceiptRecord,
  type ReceiptRepo,
} from './access.policy.retire.handler.js';

class InMemoryPolicyRepo implements PolicyRepo {
  private readonly store = new Map<string, PolicyRecord>();

  constructor(initial: PolicyRecord[]) {
    for (const record of initial) {
      this.store.set(record.policyId, { ...record });
    }
  }

  async findById(policyId: string): Promise<PolicyRecord | null> {
    const found = this.store.get(policyId);
    return found ? { ...found } : null;
  }

  async markRetired(policyId: string, retiredAt: string, _reason: string | null): Promise<PolicyRecord> {
    const found = this.store.get(policyId);
    if (!found) {
      throw new Error(`policy ${policyId} missing`);
    }
    const updated: PolicyRecord = { ...found, status: 'retired', retiredAt, version: found.version + 1 };
    this.store.set(policyId, updated);
    return { ...updated };
  }
}

class InMemoryReceiptRepo implements ReceiptRepo {
  private readonly store = new Map<string, ReceiptRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null> {
    const found = this.store.get(idempotencyKey);
    return found ? { ...found, response: { ...found.response } } : null;
  }

  async save(record: ReceiptRecord): Promise<void> {
    this.store.set(record.idempotencyKey, { ...record, response: { ...record.response } });
  }
}

class FixedClock implements Clock {
  constructor(private readonly iso: string) {}
  now(): Date {
    return new Date(this.iso);
  }
}

function buildDeps(initial: PolicyRecord[]): HandlerDeps {
  return {
    policyRepo: new InMemoryPolicyRepo(initial),
    receiptRepo: new InMemoryReceiptRepo(),
    clock: new FixedClock('2024-05-01T10:00:00.000Z'),
  };
}

const ACTIVE_POLICY: PolicyRecord = {
  policyId: 'pol_active_001',
  status: 'active',
  retiredAt: null,
  version: 1,
};

describe('access.policy.retire handler', () => {
  it('retires an active policy and returns a receipt', async () => {
    const handler = createRetirePolicyHandler(buildDeps([ACTIVE_POLICY]));
    const result = await handler({
      policyId: 'pol_active_001',
      operatorId: 'user_42',
      reason: 'no longer needed',
      idempotencyKey: 'idem-key-0001',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('retired');
    expect(result.data.policyId).toBe('pol_active_001');
    expect(result.data.idempotencyKey).toBe('idem-key-0001');
    expect(result.data.retiredAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.receiptId.startsWith('rcpt_')).toBe(true);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createRetirePolicyHandler(buildDeps([ACTIVE_POLICY]));

    const missingPolicy = await handler({ operatorId: 'user_42' });
    expect(missingPolicy.ok).toBe(false);
    if (missingPolicy.ok) return;
    expect(missingPolicy.code).toBe('INVALID_ARGUMENT');

    const badReason = await handler({
      policyId: 'pol_active_001',
      operatorId: 'user_42',
      reason: 'x'.repeat(600),
    });
    expect(badReason.ok).toBe(false);
    if (badReason.ok) return;
    expect(badReason.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = buildDeps([ACTIVE_POLICY]);
    const handler = createRetirePolicyHandler(deps);
    const payload = {
      policyId: 'pol_active_001',
      operatorId: 'user_42',
      reason: 'cleanup',
      idempotencyKey: 'idem-key-0002',
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(second.data.resultKind).toBe('retired');

    const conflict = await handler({ ...payload, reason: 'different reason' });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns POLICY_NOT_FOUND for unknown policy and already_retired for retired ones', async () => {
    const handler = createRetirePolicyHandler(
      buildDeps([
        ACTIVE_POLICY,
        { policyId: 'pol_retired_002', status: 'retired', retiredAt: '2024-01-01T00:00:00.000Z', version: 3 },
      ]),
    );

    const missing = await handler({ policyId: 'pol_missing_999', operatorId: 'user_42' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('POLICY_NOT_FOUND');

    const already = await handler({ policyId: 'pol_retired_002', operatorId: 'user_42' });
    expect(already.ok).toBe(true);
    if (!already.ok) return;
    expect(already.data.resultKind).toBe('already_retired');
    expect(already.data.retiredAt).toBe('2024-01-01T00:00:00.000Z');
  });
});
