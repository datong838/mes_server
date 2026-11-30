import { describe, expect, it } from 'vitest';
import {
  InMemoryResponsibilityRepo,
  createDeclineResponsibilityHandler,
  type ResponsibilityRecord,
} from './improvement.declineResponsibility.handler.js';

const seedRecord = (
  overrides: Partial<ResponsibilityRecord> = {},
): ResponsibilityRecord => ({
  improvementId: 'imp-1',
  responsibilityId: 'resp-1',
  status: 'PENDING',
  declinedAt: null,
  idempotencyKey: null,
  ...overrides,
});

const validRequest = () => ({
  improvementId: 'imp-1',
  responsibilityId: 'resp-1',
  operatorId: 'user-1',
  reason: 'not my responsibility',
  idempotencyKey: 'idem-1',
});

describe('improvement.declineResponsibility', () => {
  it('declines a pending responsibility (normal path)', async () => {
    const repo = new InMemoryResponsibilityRepo([seedRecord()]);
    const handler = createDeclineResponsibilityHandler({
      repo,
      now: () => new Date('2024-01-01T00:00:00.000Z'),
    });

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('DECLINED');
      expect(result.value.improvementId).toBe('imp-1');
      expect(result.value.responsibilityId).toBe('resp-1');
      expect(result.value.declinedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.value.idempotencyKey).toBe('idem-1');
    }

    const stored = await repo.findById('imp-1', 'resp-1');
    expect(stored?.status).toBe('DECLINED');
    expect(stored?.idempotencyKey).toBe('idem-1');
  });

  it('rejects invalid arguments', async () => {
    const repo = new InMemoryResponsibilityRepo([seedRecord()]);
    const handler = createDeclineResponsibilityHandler({ repo });

    const missing = await handler({
      improvementId: 'imp-1',
      responsibilityId: 'resp-1',
      operatorId: 'user-1',
      reason: '   ',
      idempotencyKey: 'idem-1',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }

    const notFound = await handler({
      ...validRequest(),
      responsibilityId: 'resp-missing',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.code).toBe('NOT_FOUND');
    }
  });

  it('is idempotent on repeated submission with same key', async () => {
    const repo = new InMemoryResponsibilityRepo([seedRecord()]);
    const handler = createDeclineResponsibilityHandler({
      repo,
      now: () => new Date('2024-02-02T00:00:00.000Z'),
    });

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }

    const conflict = await handler({
      ...validRequest(),
      responsibilityId: 'resp-other',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('CONFLICT');
    }
  });
});
