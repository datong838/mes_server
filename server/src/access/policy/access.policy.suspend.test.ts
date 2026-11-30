import { describe, expect, it } from 'vitest';
import {
  InMemoryPolicySuspendRepo,
  PolicySuspendService,
  handler,
  validateRequest,
  type PolicyRecord,
} from './access.policy.suspend.handler.js';

function makeService(seed: PolicyRecord[] = []): PolicySuspendService {
  const repo = new InMemoryPolicySuspendRepo(seed);
  return new PolicySuspendService(repo, () => new Date('2024-01-01T00:00:00.000Z'));
}

describe('access.policy.suspend handler', () => {
  it('suspends an active policy (happy path)', async () => {
    const service = makeService([{ policyId: 'pol_1', status: 'active' }]);
    const res = await handler(
      { policyId: 'pol_1', reason: 'security review', idempotencyKey: 'idem-1' },
      service,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('suspended');
    expect(res.data.policyId).toBe('pol_1');
    expect(res.data.idempotencyKey).toBe('idem-1');
    expect(res.data.receiptId).toMatch(/^rcpt_suspend_/);
    expect(res.data.suspendedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const service = makeService([{ policyId: 'pol_1', status: 'active' }]);
    const missing = await handler({}, service);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('INVALID_ARGUMENT');

    const badType = await handler({ policyId: 42 }, service);
    expect(badType.ok).toBe(false);
    if (badType.ok) return;
    expect(badType.code).toBe('INVALID_ARGUMENT');

    const badReason = await handler({ policyId: 'pol_1', reason: 'x'.repeat(600) }, service);
    expect(badReason.ok).toBe(false);
    if (badReason.ok) return;
    expect(badReason.code).toBe('INVALID_ARGUMENT');

    expect(validateRequest(null)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const service = makeService([{ policyId: 'pol_1', status: 'active' }]);
    const first = await handler({ policyId: 'pol_1', idempotencyKey: 'idem-dup' }, service);
    const second = await handler({ policyId: 'pol_1', idempotencyKey: 'idem-dup' }, service);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(second.data.resultKind).toBe('suspended');
  });

  it('returns already_suspended for a policy that is already suspended', async () => {
    const service = makeService([
      { policyId: 'pol_2', status: 'suspended', suspendedAt: '2023-12-01T00:00:00.000Z' },
    ]);
    const res = await handler({ policyId: 'pol_2', idempotencyKey: 'idem-2' }, service);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('already_suspended');
    expect(res.data.suspendedAt).toBe('2023-12-01T00:00:00.000Z');
  });

  it('reports POLICY_NOT_FOUND and POLICY_ARCHIVED', async () => {
    const service = makeService([{ policyId: 'pol_arch', status: 'archived' }]);
    const notFound = await handler({ policyId: 'pol_missing' }, service);
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.code).toBe('POLICY_NOT_FOUND');

    const archived = await handler({ policyId: 'pol_arch' }, service);
    expect(archived.ok).toBe(false);
    if (archived.ok) return;
    expect(archived.code).toBe('POLICY_ARCHIVED');
  });

  it('rejects idempotency key reuse across different policies', async () => {
    const service = makeService([
      { policyId: 'pol_a', status: 'active' },
      { policyId: 'pol_b', status: 'active' },
    ]);
    const first = await handler({ policyId: 'pol_a', idempotencyKey: 'shared' }, service);
    expect(first.ok).toBe(true);
    const conflict = await handler({ policyId: 'pol_b', idempotencyKey: 'shared' }, service);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
