import { describe, expect, it } from 'vitest';
import {
  createFreightApproveHandler,
  createInMemoryFreightApproveRepo,
  type FreightApproveRequest,
  type FreightRecord,
} from './transport.freight.approve.handler.js';

function seedRecord(overrides: Partial<FreightRecord> = {}): FreightRecord {
  return {
    freightId: 'FR-001',
    status: 'pending',
    approverId: null,
    comment: null,
    decidedAt: null,
    ...overrides,
  };
}

function buildHandler(seed: FreightRecord[] = [seedRecord()]) {
  let counter = 0;
  const repo = createInMemoryFreightApproveRepo(seed);
  const handler = createFreightApproveHandler({
    repo,
    newId: () => `idem-${++counter}`,
    now: () => new Date('2024-05-01T10:00:00.000Z'),
  });
  return { handler, repo };
}

describe('transport.freight.approve handler', () => {
  it('approves a pending freight and returns result payload', async () => {
    const { handler } = buildHandler();
    const req: FreightApproveRequest = {
      freightId: 'FR-001',
      decision: 'approved',
      approverId: 'user-42',
      comment: 'looks good',
    };

    const res = await handler(req);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.freightId).toBe('FR-001');
      expect(res.data.status).toBe('approved');
      expect(res.data.approverId).toBe('user-42');
      expect(res.data.comment).toBe('looks good');
      expect(res.data.approvedAt).toBe('2024-05-01T10:00:00.000Z');
      expect(res.data.idempotencyKey).toBe('idem-1');
      expect(res.data.resultKind).toBe('freight.approve');
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const missingFreight = await handler({
      freightId: '',
      decision: 'approved',
      approverId: 'user-42',
    });
    expect(missingFreight.ok).toBe(false);
    if (!missingFreight.ok) {
      expect(missingFreight.error.code).toBe('INVALID_ARGUMENT');
    }

    const badDecision = await handler({
      freightId: 'FR-001',
      decision: 'maybe' as unknown as 'approved',
      approverId: 'user-42',
    });
    expect(badDecision.ok).toBe(false);
    if (!badDecision.ok) {
      expect(badDecision.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingApprover = await handler({
      freightId: 'FR-001',
      decision: 'approved',
      approverId: '   ',
    });
    expect(missingApprover.ok).toBe(false);
    if (!missingApprover.ok) {
      expect(missingApprover.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission of the same decision', async () => {
    const { handler } = buildHandler();
    const req: FreightApproveRequest = {
      freightId: 'FR-001',
      decision: 'approved',
      approverId: 'user-42',
      comment: 'ok',
      idempotencyKey: 'fixed-key',
    };

    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
      expect(second.data.idempotencyKey).toBe('fixed-key');
    }
  });

  it('returns NOT_FOUND for unknown freight and ALREADY_DECIDED for conflicting decision', async () => {
    const { handler } = buildHandler([
      seedRecord({ freightId: 'FR-002', status: 'rejected', approverId: 'user-7', decidedAt: '2024-04-01T00:00:00.000Z' }),
    ]);

    const notFound = await handler({
      freightId: 'FR-404',
      decision: 'approved',
      approverId: 'user-42',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const conflict = await handler({
      freightId: 'FR-002',
      decision: 'approved',
      approverId: 'user-42',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('ALREADY_DECIDED');
    }
  });
});
