import { describe, expect, it } from 'vitest';
import {
  createInMemoryNoticeRepo,
  reopenClosedNotice,
  type ClosedNoticeRecord,
  type Clock,
} from './delivery.reopenClosedNotice.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-06-01T12:00:00.000Z') };

function seedRecord(overrides: Partial<ClosedNoticeRecord> = {}): ClosedNoticeRecord {
  return {
    noticeId: 'notice-1',
    tenantId: 'tenant-1',
    deliveryId: 'delivery-1',
    status: 'closed',
    closedAt: '2024-05-01T00:00:00.000Z',
    reopenedAt: null,
    reopenReason: null,
    version: 1,
    ...overrides,
  };
}

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    noticeId: 'notice-1',
    operatorId: 'op-1',
    reason: 'customer requested reopen',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('delivery.reopenClosedNotice', () => {
  it('reopens a closed notice on the happy path', async () => {
    const repo = createInMemoryNoticeRepo([seedRecord()]);
    const result = await reopenClosedNotice(validInput(), { repo, clock: fixedClock });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.noticeId).toBe('notice-1');
    expect(result.value.status).toBe('reopened');
    expect(result.value.reopenedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(result.value.version).toBe(2);
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant-1', 'notice-1');
    expect(stored?.status).toBe('reopened');
    expect(stored?.reopenReason).toBe('customer requested reopen');
  });

  it('rejects invalid arguments', async () => {
    const repo = createInMemoryNoticeRepo([seedRecord()]);
    const missing = await reopenClosedNotice(validInput({ noticeId: '' }), { repo, clock: fixedClock });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(missing.error.details?.['field']).toBe('noticeId');
    }

    const notObject = await reopenClosedNotice(null, { repo, clock: fixedClock });
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const tooLong = await reopenClosedNotice(validInput({ reason: 'x'.repeat(501) }), {
      repo,
      clock: fixedClock,
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.error.code).toBe('INVALID_ARGUMENT');
      expect(tooLong.error.details?.['field']).toBe('reason');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = createInMemoryNoticeRepo([seedRecord()]);
    const first = await reopenClosedNotice(validInput(), { repo, clock: fixedClock });
    expect(first.ok).toBe(true);
    const second = await reopenClosedNotice(validInput(), { repo, clock: fixedClock });
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.reopenedAt).toBe(first.value.reopenedAt);

    const conflict = await reopenClosedNotice(validInput({ noticeId: 'notice-2' }), {
      repo,
      clock: fixedClock,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('returns NOTICE_NOT_FOUND and NOTICE_NOT_CLOSED for invalid states', async () => {
    const emptyRepo = createInMemoryNoticeRepo([]);
    const notFound = await reopenClosedNotice(validInput(), { repo: emptyRepo, clock: fixedClock });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOTICE_NOT_FOUND');
    }

    const reopenedRepo = createInMemoryNoticeRepo([
      seedRecord({ status: 'reopened', reopenedAt: '2024-05-02T00:00:00.000Z', version: 2 }),
    ]);
    const notClosed = await reopenClosedNotice(validInput(), {
      repo: reopenedRepo,
      clock: fixedClock,
    });
    expect(notClosed.ok).toBe(false);
    if (!notClosed.ok) {
      expect(notClosed.error.code).toBe('NOTICE_NOT_CLOSED');
    }
  });
});
