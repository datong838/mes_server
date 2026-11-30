import { describe, expect, it } from 'vitest';

import {
  InMemoryRuleRepo,
  RuleReturnPendingErrorCode,
  createRuleReturnPendingHandler,
  type RuleRecord,
  type RuleReturnPendingDeps,
} from './rule.returnPending.handler.js';

function makeDeps(seed?: RuleRecord): {
  deps: RuleReturnPendingDeps;
  repo: InMemoryRuleRepo;
} {
  const repo = new InMemoryRuleRepo();
  if (seed) {
    repo.seed(seed);
  }
  const deps: RuleReturnPendingDeps = {
    repo,
    now: () => '2024-01-01T00:00:00.000Z',
  };
  return { deps, repo };
}

const baseRule: RuleRecord = {
  id: 'rule-1',
  tenantId: 'tenant-1',
  name: 'demo rule',
  status: 'lent',
  lastReturnRequestId: null,
  updatedAt: '2023-12-31T00:00:00.000Z',
};

describe('rule.returnPending handler', () => {
  it('正常路径：lent 规则成功置为 returnPending', async () => {
    const { deps } = makeDeps({ ...baseRule });
    const handler = createRuleReturnPendingHandler(deps);

    const result = await handler.handle({
      ruleId: 'rule-1',
      tenantId: 'tenant-1',
      requestId: 'req-1',
      operatorId: 'user-1',
      remark: '归还登记',
    });

    expect(result.ok).toBe(true);
    expect(result.data).toBeDefined();
    expect(result.data?.status).toBe('returnPending');
    expect(result.data?.idempotent).toBe(false);
    expect(result.data?.requestId).toBe('req-1');
    expect(result.data?.updatedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('参数非法：缺少 ruleId 返回 INVALID_ARGUMENT', async () => {
    const { deps } = makeDeps({ ...baseRule });
    const handler = createRuleReturnPendingHandler(deps);

    const result = await handler.handle({
      tenantId: 'tenant-1',
      requestId: 'req-1',
      operatorId: 'user-1',
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(RuleReturnPendingErrorCode.INVALID_ARGUMENT);
    expect(result.error?.details?.field).toBe('ruleId');
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    const { deps } = makeDeps({ ...baseRule });
    const handler = createRuleReturnPendingHandler(deps);

    const result = await handler.handle('not-an-object');

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(RuleReturnPendingErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交（幂等）：同一 requestId 返回 idempotent=true 且状态不变', async () => {
    const { deps } = makeDeps({ ...baseRule });
    const handler = createRuleReturnPendingHandler(deps);

    const payload = {
      ruleId: 'rule-1',
      tenantId: 'tenant-1',
      requestId: 'req-dup',
      operatorId: 'user-1',
    };

    const first = await handler.handle(payload);
    expect(first.ok).toBe(true);
    expect(first.data?.idempotent).toBe(false);

    const second = await handler.handle(payload);
    expect(second.ok).toBe(true);
    expect(second.data?.idempotent).toBe(true);
    expect(second.data?.status).toBe('returnPending');
    expect(second.data?.updatedAt).toBe(first.data?.updatedAt);
  });

  it('规则不存在返回 RULE_NOT_FOUND', async () => {
    const { deps } = makeDeps();
    const handler = createRuleReturnPendingHandler(deps);

    const result = await handler.handle({
      ruleId: 'missing',
      tenantId: 'tenant-1',
      requestId: 'req-1',
      operatorId: 'user-1',
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(RuleReturnPendingErrorCode.RULE_NOT_FOUND);
  });

  it('非法状态迁移返回 INVALID_STATE', async () => {
    const { deps } = makeDeps({ ...baseRule, status: 'draft' });
    const handler = createRuleReturnPendingHandler(deps);

    const result = await handler.handle({
      ruleId: 'rule-1',
      tenantId: 'tenant-1',
      requestId: 'req-1',
      operatorId: 'user-1',
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(RuleReturnPendingErrorCode.INVALID_STATE);
  });
});
