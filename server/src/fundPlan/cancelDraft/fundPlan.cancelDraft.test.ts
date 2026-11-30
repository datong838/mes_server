import { describe, it, expect } from 'vitest';
import {
  fundPlanCancelDraftHandler,
  validateRequest,
  InMemoryFundPlanRepo,
  InMemoryIdempotencyStore,
  type FundPlanRecord,
  type HandlerDeps,
} from './fundPlan.cancelDraft.handler.js';

function seedPlan(overrides: Partial<FundPlanRecord> = {}): FundPlanRecord {
  return {
    id: 'plan-1',
    tenantId: 'tenant-1',
    planNo: 'FP-2024-0001',
    status: 'DRAFT',
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: FundPlanRecord[] = [seedPlan()]): HandlerDeps {
  return {
    repo: new InMemoryFundPlanRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
    now: () => new Date('2024-02-01T10:00:00.000Z'),
  };
}

const baseReq = {
  tenantId: 'tenant-1',
  planId: 'plan-1',
  operatorId: 'user-9',
  reason: 'duplicated draft',
  idempotencyKey: 'idem-001',
};

describe('fundPlan.cancelDraft handler', () => {
  it('正常路径：撤销草稿成功', async () => {
    const deps = makeDeps();
    const res = await fundPlanCancelDraftHandler(baseReq, deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.planId).toBe('plan-1');
    expect(res.data.planNo).toBe('FP-2024-0001');
    expect(res.data.status).toBe('CANCELLED');
    expect(res.data.version).toBe(2);
    expect(res.data.cancelledAt).toBe('2024-02-01T10:00:00.000Z');
    expect(res.data.idempotentReplay).toBe(false);

    const stored = await deps.repo.findById('tenant-1', 'plan-1');
    expect(stored?.status).toBe('CANCELLED');
    expect(stored?.version).toBe(2);
  });

  it('参数非法：缺少 planId 返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await fundPlanCancelDraftHandler(
      { tenantId: 'tenant-1', operatorId: 'user-9', idempotencyKey: 'idem-x' },
      deps,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details?.field).toBe('planId');
  });

  it('参数非法：reason 超长返回 INVALID_ARGUMENT', () => {
    const bad = validateRequest({ ...baseReq, reason: 'x'.repeat(501) });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code).toBe('INVALID_ARGUMENT');
    expect(bad.error.details?.field).toBe('reason');
  });

  it('重复提交：同一 idempotencyKey 返回首次结果且标记 replay', async () => {
    const deps = makeDeps();
    const first = await fundPlanCancelDraftHandler(baseReq, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await fundPlanCancelDraftHandler(baseReq, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.cancelledAt).toBe(first.data.cancelledAt);
  });

  it('状态非法：非 DRAFT 计划返回 INVALID_STATUS', async () => {
    const deps = makeDeps([seedPlan({ status: 'APPROVED' })]);
    const res = await fundPlanCancelDraftHandler(baseReq, deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_STATUS');
  });

  it('不存在：返回 NOT_FOUND', async () => {
    const deps = makeDeps([]);
    const res = await fundPlanCancelDraftHandler(baseReq, deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NOT_FOUND');
  });
});
