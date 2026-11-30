import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReopenApprovedHandler,
  InMemoryPeriodRepo,
  type Clock,
  type PeriodRecord,
  type ReopenApprovedRequest,
} from './period.reopenApproved.handler.js';

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');
const fixedClock: Clock = { now: () => FIXED_NOW };

function seedApprovedPeriod(overrides: Partial<PeriodRecord> = {}): PeriodRecord {
  return {
    periodId: 'P-2024-05',
    tenantId: 'T-1',
    fiscalYear: 2024,
    fiscalPeriod: 5,
    status: 'APPROVED',
    approvedBy: 'user-approver',
    approvedAt: '2024-05-31T00:00:00.000Z',
    reopenedBy: null,
    reopenedAt: null,
    reopenReason: null,
    version: 3,
    ...overrides,
  };
}

function validRequest(
  overrides: Partial<ReopenApprovedRequest> = {},
): ReopenApprovedRequest {
  return {
    tenantId: 'T-1',
    periodId: 'P-2024-05',
    reason: 'late adjustment needed',
    operatorId: 'user-op',
    idempotencyKey: 'idem-001',
    ...overrides,
  };
}

let repo: InMemoryPeriodRepo;
let handler: ReturnType<typeof createReopenApprovedHandler>;

beforeEach(() => {
  repo = new InMemoryPeriodRepo([seedApprovedPeriod()]);
  handler = createReopenApprovedHandler({ repo, clock: fixedClock });
});

describe('period.reopenApproved', () => {
  it('reopens an approved period (happy path)', async () => {
    const result = await handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('REOPENED');
    expect(result.data.reopenedBy).toBe('user-op');
    expect(result.data.reopenedAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.reopenReason).toBe('late adjustment needed');
    expect(result.data.version).toBe(4);
    expect(result.data.idempotencyKey).toBe('idem-001');

    const persisted = await repo.findById('T-1', 'P-2024-05');
    expect(persisted?.status).toBe('REOPENED');
    expect(persisted?.version).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const missing = await handler({ tenantId: 'T-1' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');
    expect(missing.error.details?.fields).toEqual(
      expect.arrayContaining(['periodId', 'reason', 'operatorId', 'idempotencyKey']),
    );

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const tooLong = await handler(validRequest({ reason: 'x'.repeat(501) }));
    expect(tooLong.ok).toBe(false);
    if (tooLong.ok) return;
    expect(tooLong.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data).toEqual(first.data);

    const persisted = await repo.findById('T-1', 'P-2024-05');
    expect(persisted?.version).toBe(4);
  });

  it('returns PERIOD_NOT_FOUND for unknown period', async () => {
    const result = await handler(validRequest({ periodId: 'P-UNKNOWN' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('PERIOD_NOT_FOUND');
  });

  it('returns INVALID_STATE when period is already reopened', async () => {
    const reopenedRepo = new InMemoryPeriodRepo([
      seedApprovedPeriod({ status: 'REOPENED' }),
    ]);
    const h = createReopenApprovedHandler({ repo: reopenedRepo, clock: fixedClock });
    const result = await h(validRequest());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_STATE');
  });
});
