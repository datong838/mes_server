import { describe, expect, it } from 'vitest';
import {
  closePeriod,
  createInMemoryPeriodCloseRepo,
  fingerprintRequest,
  validatePeriodCloseRequest,
  type PeriodCloseDeps,
  type PeriodRecord,
} from './period.close.handler.js';

const FIXED_NOW = new Date('2025-01-31T12:00:00.000Z');

function makeDeps(seed: readonly PeriodRecord[]): PeriodCloseDeps {
  return {
    repo: createInMemoryPeriodCloseRepo(seed),
    now: () => FIXED_NOW,
  };
}

const openPeriod: PeriodRecord = {
  periodId: '2025-01',
  status: 'OPEN',
  openEntries: 0,
};

const validRequest = {
  periodId: '2025-01',
  closedBy: 'user@example.com',
  idempotencyKey: 'idem-key-0001',
  reason: 'month end close',
};

describe('period.close handler', () => {
  it('closes an open period successfully', async () => {
    const deps = makeDeps([openPeriod]);
    const result = await closePeriod(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.periodId).toBe('2025-01');
    expect(result.value.status).toBe('CLOSED');
    expect(result.value.closedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.closedBy).toBe('user@example.com');
    expect(result.value.replayed).toBe(false);

    const stored = await deps.repo.findById('2025-01');
    expect(stored?.status).toBe('CLOSED');
    expect(stored?.idempotencyKey).toBe('idem-key-0001');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([openPeriod]);

    const missing = await closePeriod({ closedBy: 'user@example.com', idempotencyKey: 'idem-key-0001' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('INVALID_ARGUMENT');

    const badKey = await closePeriod({ ...validRequest, idempotencyKey: 'short' }, deps);
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.code).toBe('INVALID_ARGUMENT');

    const notObject = await closePeriod('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');

    const parsed = validatePeriodCloseRequest(validRequest);
    expect(parsed.ok).toBe(true);
  });

  it('is idempotent on repeated submission with same key', async () => {
    const deps = makeDeps([openPeriod]);

    const first = await closePeriod(validRequest, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.replayed).toBe(false);

    const second = await closePeriod(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.replayed).toBe(true);
    expect(second.value.closedAt).toBe(first.value.closedAt);
    expect(second.value.idempotencyKey).toBe(first.value.idempotencyKey);
  });

  it('rejects closing an already closed period with a different key', async () => {
    const deps = makeDeps([openPeriod]);
    const first = await closePeriod(validRequest, deps);
    expect(first.ok).toBe(true);

    const conflict = await closePeriod({ ...validRequest, idempotencyKey: 'idem-key-9999' }, deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('PERIOD_ALREADY_CLOSED');
  });

  it('rejects closing a period with open entries and unknown periods', async () => {
    const deps = makeDeps([{ periodId: '2025-02', status: 'OPEN', openEntries: 3 }]);

    const blocked = await closePeriod({ ...validRequest, periodId: '2025-02' }, deps);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('PERIOD_HAS_OPEN_ENTRIES');

    const missing = await closePeriod({ ...validRequest, periodId: '2025-03' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('PERIOD_NOT_FOUND');
  });

  it('produces a stable request fingerprint', () => {
    const a = fingerprintRequest({ periodId: '2025-01', closedBy: 'u', idempotencyKey: 'idem-key-0001' });
    const b = fingerprintRequest({ periodId: '2025-01', closedBy: 'u', idempotencyKey: 'idem-key-0001' });
    const c = fingerprintRequest({ periodId: '2025-01', closedBy: 'u', idempotencyKey: 'idem-key-0002' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toHaveLength(64);
  });
});
