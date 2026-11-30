import { describe, it, expect } from 'vitest';
import {
  handleApprovePost,
  createInMemoryDeps,
  type ExpenseRecord,
  type ApprovePostRequest,
} from './expense.approvePost.handler.js';

function seedRecord(overrides: Partial<ExpenseRecord> = {}): ExpenseRecord {
  return {
    id: 'exp-1',
    tenantId: 'tenant-a',
    status: 'submitted',
    amountCents: 12345,
    currency: 'CNY',
    approvedBy: null,
    approvedAt: null,
    postedAt: null,
    version: 1,
    ...overrides,
  };
}

function baseReq(overrides: Partial<ApprovePostRequest> = {}): ApprovePostRequest {
  return {
    tenantId: 'tenant-a',
    expenseId: 'exp-1',
    actorId: 'user-1',
    idempotencyKey: 'idem-1',
    approve: true,
    ...overrides,
  };
}

describe('expense.approvePost', () => {
  it('approves a submitted expense (happy path)', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const res = await handleApprovePost(baseReq(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.status).toBe('approved');
    expect(res.value.approvedBy).toBe('user-1');
    expect(res.value.approvedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.value.version).toBe(2);
    expect(res.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const res = await handleApprovePost(
      { tenantId: 'tenant-a', expenseId: '', actorId: 'user-1', idempotencyKey: 'k', approve: 'yes' },
      deps,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });

  it('replays idempotent duplicate submission', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const first = await handleApprovePost(baseReq(), deps);
    expect(first.ok).toBe(true);
    const second = await handleApprovePost(baseReq(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.status).toBe('approved');
    expect(second.value.version).toBe(2);
  });

  it('returns NOT_FOUND for unknown expense', async () => {
    const deps = createInMemoryDeps([]);
    const res = await handleApprovePost(baseReq(), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NOT_FOUND');
  });

  it('returns CONFLICT_STATE when already terminal', async () => {
    const deps = createInMemoryDeps([seedRecord({ status: 'approved' })]);
    const res = await handleApprovePost(baseReq(), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('CONFLICT_STATE');
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused with different payload', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const first = await handleApprovePost(baseReq(), deps);
    expect(first.ok).toBe(true);
    const second = await handleApprovePost(baseReq({ approve: false }), deps);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
