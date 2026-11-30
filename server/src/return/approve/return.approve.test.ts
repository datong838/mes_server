import { describe, expect, it } from 'vitest';
import {
  ReturnApproveHandler,
  type ReturnApproveRepo,
  type ReturnOrderRecord,
} from './return.approve.handler.js';

function createInMemoryRepo(seed: ReturnOrderRecord[]): ReturnApproveRepo {
  const rows = new Map<string, ReturnOrderRecord>();
  for (const row of seed) {
    rows.set(row.returnId, { ...row });
  }

  return {
    async findById(returnId: string): Promise<ReturnOrderRecord | null> {
      const row = rows.get(returnId);
      return row ? { ...row } : null;
    },
    async findByIdempotencyKey(idempotencyKey: string): Promise<ReturnOrderRecord | null> {
      for (const row of rows.values()) {
        if (row.idempotencyKey === idempotencyKey) {
          return { ...row };
        }
      }
      return null;
    },
    async updateApproval(input): Promise<ReturnOrderRecord> {
      const row = rows.get(input.returnId);
      if (!row) {
        throw new Error(`row not found: ${input.returnId}`);
      }
      const updated: ReturnOrderRecord = {
        ...row,
        status: input.status,
        approverId: input.approverId,
        approvedAt: input.approvedAt,
        idempotencyKey: input.idempotencyKey,
      };
      rows.set(input.returnId, updated);
      return { ...updated };
    },
  };
}

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function pendingReturn(returnId: string): ReturnOrderRecord {
  return {
    returnId,
    status: 'PENDING',
    approverId: null,
    approvedAt: null,
    idempotencyKey: null,
  };
}

describe('return.approve handler', () => {
  it('approves a pending return (normal path)', async () => {
    const repo = createInMemoryRepo([pendingReturn('ret_001')]);
    const handler = new ReturnApproveHandler(repo, () => FIXED_NOW);

    const result = await handler.handle({
      returnId: 'ret_001',
      approverId: 'user_42',
      decision: 'APPROVE',
      comment: 'looks good',
      idempotencyKey: 'idem-key-0001',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.returnId).toBe('ret_001');
      expect(result.value.status).toBe('APPROVED');
      expect(result.value.approverId).toBe('user_42');
      expect(result.value.approvedAt).toBe(FIXED_NOW.toISOString());
      expect(result.value.idempotentReplay).toBe(false);
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = createInMemoryRepo([pendingReturn('ret_002')]);
    const handler = new ReturnApproveHandler(repo, () => FIXED_NOW);

    const missingDecision = await handler.handle({
      returnId: 'ret_002',
      approverId: 'user_42',
      idempotencyKey: 'idem-key-0002',
    });
    expect(missingDecision.ok).toBe(false);
    if (!missingDecision.ok) {
      expect(missingDecision.error.code).toBe('INVALID_ARGUMENT');
    }

    const badReturnId = await handler.handle({
      returnId: 'bad id!',
      approverId: 'user_42',
      decision: 'APPROVE',
      idempotencyKey: 'idem-key-0003',
    });
    expect(badReturnId.ok).toBe(false);
    if (!badReturnId.ok) {
      expect(badReturnId.error.code).toBe('INVALID_ARGUMENT');
      expect(badReturnId.error.details?.field).toBe('returnId');
    }

    const notObject = await handler.handle('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission with same key', async () => {
    const repo = createInMemoryRepo([pendingReturn('ret_003')]);
    const handler = new ReturnApproveHandler(repo, () => FIXED_NOW);

    const payload = {
      returnId: 'ret_003',
      approverId: 'user_42',
      decision: 'APPROVE' as const,
      idempotencyKey: 'idem-key-0004',
    };

    const first = await handler.handle(payload);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.idempotentReplay).toBe(false);
    }

    const second = await handler.handle(payload);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.idempotentReplay).toBe(true);
      expect(second.value.status).toBe('APPROVED');
      expect(second.value.approvedAt).toBe(FIXED_NOW.toISOString());
    }
  });

  it('returns RETURN_NOT_FOUND for unknown return', async () => {
    const repo = createInMemoryRepo([]);
    const handler = new ReturnApproveHandler(repo, () => FIXED_NOW);

    const result = await handler.handle({
      returnId: 'ret_missing',
      approverId: 'user_42',
      decision: 'REJECT',
      idempotencyKey: 'idem-key-0005',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('RETURN_NOT_FOUND');
    }
  });

  it('returns INVALID_STATE when return already decided', async () => {
    const decided: ReturnOrderRecord = {
      returnId: 'ret_004',
      status: 'APPROVED',
      approverId: 'user_1',
      approvedAt: FIXED_NOW.toISOString(),
      idempotencyKey: 'idem-key-0006',
    };
    const repo = createInMemoryRepo([decided]);
    const handler = new ReturnApproveHandler(repo, () => FIXED_NOW);

    const result = await handler.handle({
      returnId: 'ret_004',
      approverId: 'user_42',
      decision: 'REJECT',
      idempotencyKey: 'idem-key-0007',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_STATE');
    }
  });
});
