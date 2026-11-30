import { describe, expect, it } from 'vitest';
import {
  InMemoryEngineeringChangeRepo,
  createApplyApprovedChangeHandler,
  isApplyChangeError,
  type ApplyApprovedChangeResponse,
  type EngineeringChangeRecord,
} from './engineering.applyApprovedChange.handler.js';

function makeRecord(overrides: Partial<EngineeringChangeRecord> = {}): EngineeringChangeRecord {
  return {
    changeId: 'chg-1',
    tenantId: 'tenant-1',
    status: 'approved',
    targetType: 'bom',
    targetId: 'bom-9',
    payload: { field: 'qty', from: 1, to: 2 },
    appliedAt: null,
    appliedBy: null,
    idempotencyKey: null,
    ...overrides,
  };
}

function setup(seed: EngineeringChangeRecord[] = [makeRecord()]) {
  const repo = new InMemoryEngineeringChangeRepo();
  for (const r of seed) {
    repo.seed(r);
  }
  let seq = 0;
  const handler = createApplyApprovedChangeHandler({
    repo,
    newId: () => `app-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
  return { repo, handler };
}

describe('engineering.applyApprovedChange', () => {
  it('正常路径：approved 变更被应用并返回 applied 状态', async () => {
    const { handler, repo } = setup();
    const result = await handler({
      tenantId: 'tenant-1',
      changeId: 'chg-1',
      operatorId: 'user-7',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected ok result');
    }
    const value: ApplyApprovedChangeResponse = result.value;
    expect(value.status).toBe('applied');
    expect(value.appliedBy).toBe('user-7');
    expect(value.appliedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(value.idempotentReplay).toBe(false);
    expect(value.applicationId).toBe('app-1');

    const persisted = await repo.findById('tenant-1', 'chg-1');
    expect(persisted?.status).toBe('applied');
    expect(persisted?.appliedBy).toBe('user-7');
  });

  it('参数非法：缺少 changeId 返回 INVALID_ARGUMENT', async () => {
    const { handler } = setup();
    const result = await handler({ tenantId: 'tenant-1', operatorId: 'user-7' });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected error result');
    }
    expect(isApplyChangeError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.field).toBe('changeId');
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    const { handler } = setup();
    const result = await handler(null);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected error result');
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：相同 idempotencyKey 回放且不重复应用', async () => {
    const { handler, repo } = setup();
    const req = {
      tenantId: 'tenant-1',
      changeId: 'chg-1',
      operatorId: 'user-7',
      idempotencyKey: 'idem-1',
    };

    const first = await handler(req);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected ok result');
    }
    expect(first.value.idempotentReplay).toBe(false);

    const second = await handler(req);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected ok result');
    }
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.appliedAt).toBe(first.value.appliedAt);

    const persisted = await repo.findById('tenant-1', 'chg-1');
    expect(persisted?.status).toBe('applied');
  });

  it('状态非法：draft 变更不可应用', async () => {
    const { handler } = setup([makeRecord({ status: 'draft' })]);
    const result = await handler({ tenantId: 'tenant-1', changeId: 'chg-1', operatorId: 'user-7' });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected error result');
    }
    expect(result.error.code).toBe('INVALID_STATE');
  });

  it('变更不存在返回 CHANGE_NOT_FOUND', async () => {
    const { handler } = setup([]);
    const result = await handler({ tenantId: 'tenant-1', changeId: 'missing', operatorId: 'user-7' });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected error result');
    }
    expect(result.error.code).toBe('CHANGE_NOT_FOUND');
  });
});
