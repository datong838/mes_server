import { describe, expect, it } from 'vitest';
import {
  createFixedClock,
  createInMemoryPlanRepo,
  createInMemoryReceiptRepo,
  createReviseDraftHandler,
  createSequentialIdGenerator,
  type HandlerDeps,
  type PlanRecord,
  type ReviseDraftResponse,
} from './quality.plan.reviseDraft.handler.js';

function seedPlan(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-1',
    planNo: 'QP-2024-001',
    title: '初始质量计划',
    status: 'draft',
    revision: 1,
    items: [
      { code: 'C1', name: '外观检查', checkPoint: '表面', standard: '无划痕' },
    ],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function buildDeps(seed: PlanRecord[] = [seedPlan()]): HandlerDeps {
  return {
    planRepo: createInMemoryPlanRepo(seed),
    receiptRepo: createInMemoryReceiptRepo(),
    clock: createFixedClock(2000),
    newId: createSequentialIdGenerator('receipt', 1),
  };
}

function expectSuccess(result: { ok: boolean; data?: ReviseDraftResponse }): ReviseDraftResponse {
  expect(result.ok).toBe(true);
  if (result.ok !== true || result.data === undefined) {
    throw new Error('expected success result');
  }
  return result.data;
}

describe('quality.plan.reviseDraft handler', () => {
  it('正常路径：修订草稿成功并返回新版本', async () => {
    const deps = buildDeps();
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      planId: 'plan-1',
      idempotencyKey: 'idem-1',
      expectedRevision: 1,
      title: '修订后的质量计划',
      items: [
        { code: 'C1', name: '外观检查', checkPoint: '表面', standard: '无划痕、无凹陷' },
        { code: 'C2', name: '尺寸检查', checkPoint: '长度', standard: '±0.1mm' },
      ],
      remark: '按评审意见修订',
    });

    const data = expectSuccess(result);
    expect(data.planId).toBe('plan-1');
    expect(data.planNo).toBe('QP-2024-001');
    expect(data.revision).toBe(2);
    expect(data.status).toBe('revised');
    expect(data.resultKind).toBe('updated');
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.receiptId).toBe('receipt-1');
    expect(data.updatedAt).toBe(2000);

    const stored = await deps.planRepo.getById('plan-1');
    expect(stored).toBeDefined();
    expect(stored?.title).toBe('修订后的质量计划');
    expect(stored?.items).toHaveLength(2);
    expect(stored?.revision).toBe(2);
  });

  it('参数非法：缺少 planId 返回 INVALID_ARGUMENT', async () => {
    const handler = createReviseDraftHandler(buildDeps());

    const result = await handler({
      idempotencyKey: 'idem-2',
      expectedRevision: 1,
      title: 'x',
    });

    expect(result.ok).toBe(false);
    if (result.ok !== false) {
      throw new Error('expected failure result');
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：expectedRevision 非整数返回 INVALID_ARGUMENT', async () => {
    const handler = createReviseDraftHandler(buildDeps());

    const result = await handler({
      planId: 'plan-1',
      idempotencyKey: 'idem-3',
      expectedRevision: 1.5,
      title: 'x',
    });

    expect(result.ok).toBe(false);
    if (result.ok !== false) {
      throw new Error('expected failure result');
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 与相同内容返回同一回执', async () => {
    const deps = buildDeps();
    const handler = createReviseDraftHandler(deps);
    const payload = {
      planId: 'plan-1',
      idempotencyKey: 'idem-dup',
      expectedRevision: 1,
      title: '幂等修订',
    };

    const first = expectSuccess(await handler(payload));
    const second = expectSuccess(await handler(payload));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.revision).toBe(first.revision);
    expect(second.updatedAt).toBe(first.updatedAt);

    const stored = await deps.planRepo.getById('plan-1');
    expect(stored?.revision).toBe(2);
  });

  it('重复提交：相同 idempotencyKey 但内容不同返回 IDEMPOTENCY_MISMATCH', async () => {
    const handler = createReviseDraftHandler(buildDeps());

    expectSuccess(
      await handler({
        planId: 'plan-1',
        idempotencyKey: 'idem-conflict',
        expectedRevision: 1,
        title: '第一次',
      }),
    );

    const result = await handler({
      planId: 'plan-1',
      idempotencyKey: 'idem-conflict',
      expectedRevision: 1,
      title: '第二次',
    });

    expect(result.ok).toBe(false);
    if (result.ok !== false) {
      throw new Error('expected failure result');
    }
    expect(result.error.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('版本冲突：expectedRevision 与当前版本不一致返回 CONFLICT', async () => {
    const handler = createReviseDraftHandler(buildDeps());

    const result = await handler({
      planId: 'plan-1',
      idempotencyKey: 'idem-stale',
      expectedRevision: 5,
      title: '过期修订',
    });

    expect(result.ok).toBe(false);
    if (result.ok !== false) {
      throw new Error('expected failure result');
    }
    expect(result.error.code).toBe('CONFLICT');
  });

  it('计划不存在：返回 NOT_FOUND', async () => {
    const handler = createReviseDraftHandler(buildDeps());

    const result = await handler({
      planId: 'plan-missing',
      idempotencyKey: 'idem-missing',
      expectedRevision: 1,
      title: '不存在',
    });

    expect(result.ok).toBe(false);
    if (result.ok !== false) {
      throw new Error('expected failure result');
    }
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
