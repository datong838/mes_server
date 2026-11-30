import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReleaseUnallocatedHandler,
  InMemoryAllocationRepo,
  type ScopeRecord,
} from './energy.allocation.releaseUnallocated.handler.js';

function seed(): ScopeRecord[] {
  return [
    { scopeId: 'site-A', allocated: 100, unallocated: 50 },
    { scopeId: 'site-B', allocated: 10, unallocated: 0 },
  ];
}

describe('energy.allocation.releaseUnallocated', () => {
  let repo: InMemoryAllocationRepo;
  let handler: ReturnType<typeof createReleaseUnallocatedHandler>;

  beforeEach(() => {
    repo = new InMemoryAllocationRepo(seed());
    handler = createReleaseUnallocatedHandler({ repo });
  });

  it('releases allocated energy back to the unallocated pool (happy path)', async () => {
    const res = await handler({
      requestId: 'req-1',
      scopeId: 'site-A',
      amount: 30,
      unit: 'kWh',
      reason: 'over-reserved',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.releasedAmount).toBe(30);
    expect(res.data.unallocatedBalance).toBe(80);
    expect(res.data.idempotentReplay).toBe(false);

    const scope = await repo.getScope('site-A');
    expect(scope).toEqual({ scopeId: 'site-A', allocated: 70, unallocated: 80 });
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const badAmount = await handler({
      requestId: 'req-2',
      scopeId: 'site-A',
      amount: -5,
      unit: 'kWh',
    });
    expect(badAmount.ok).toBe(false);
    if (!badAmount.ok) expect(badAmount.code).toBe('INVALID_ARGUMENT');

    const missingScope = await handler({
      requestId: 'req-3',
      amount: 5,
      unit: 'kWh',
    });
    expect(missingScope.ok).toBe(false);
    if (!missingScope.ok) expect(missingScope.code).toBe('INVALID_ARGUMENT');

    const badUnit = await handler({
      requestId: 'req-4',
      scopeId: 'site-A',
      amount: 5,
      unit: 'MWh',
    });
    expect(badUnit.ok).toBe(false);
    if (!badUnit.ok) expect(badUnit.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions of the same requestId', async () => {
    const payload = {
      requestId: 'req-dup',
      scopeId: 'site-A',
      amount: 20,
      unit: 'kWh' as const,
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotentReplay).toBe(false);

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.releasedAmount).toBe(20);
    expect(second.data.unallocatedBalance).toBe(first.data.unallocatedBalance);

    // Balance must only be mutated once.
    const scope = await repo.getScope('site-A');
    expect(scope).toEqual({ scopeId: 'site-A', allocated: 80, unallocated: 70 });
  });

  it('rejects reuse of a requestId with a different payload', async () => {
    const first = await handler({
      requestId: 'req-conflict',
      scopeId: 'site-A',
      amount: 10,
      unit: 'kWh',
    });
    expect(first.ok).toBe(true);

    const conflict = await handler({
      requestId: 'req-conflict',
      scopeId: 'site-A',
      amount: 15,
      unit: 'kWh',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('fails when scope is unknown or allocated is insufficient', async () => {
    const notFound = await handler({
      requestId: 'req-nf',
      scopeId: 'site-Z',
      amount: 1,
      unit: 'kWh',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('SCOPE_NOT_FOUND');

    const insufficient = await handler({
      requestId: 'req-ins',
      scopeId: 'site-B',
      amount: 50,
      unit: 'kWh',
    });
    expect(insufficient.ok).toBe(false);
    if (!insufficient.ok) expect(insufficient.code).toBe('INSUFFICIENT_ALLOCATED');
  });
});
