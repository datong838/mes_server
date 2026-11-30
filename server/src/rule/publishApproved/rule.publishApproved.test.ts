import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyStore,
  InMemoryRuleRepo,
  PublishApprovedHandler,
  fingerprint,
  type Clock,
  type RuleVersionRecord,
} from './rule.publishApproved.handler.js';

const fixedClock: Clock = {
  now: () => new Date('2024-01-01T00:00:00.000Z'),
};

function draft(ruleId = 'rule-1', version = 1): RuleVersionRecord {
  return { ruleId, version, status: 'DRAFT', approvedAt: null, approvedBy: null };
}

function makeHandler(seed: RuleVersionRecord[] = [draft()]): PublishApprovedHandler {
  const repo = new InMemoryRuleRepo();
  for (const r of seed) repo.seed(r);
  return new PublishApprovedHandler(repo, new InMemoryIdempotencyStore(), fixedClock);
}

const validReq = {
  ruleId: 'rule-1',
  version: 1,
  operatorId: 'user-42',
  idempotencyKey: 'idem-key-0001',
};

describe('rule.publishApproved', () => {
  it('正常路径：DRAFT 版本发布为 APPROVED', async () => {
    const handler = makeHandler();
    const res = await handler.handle(validReq);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.status).toBe('APPROVED');
    expect(res.data.approvedBy).toBe('user-42');
    expect(res.data.approvedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data.idempotentReplay).toBe(false);
  });

  it('参数非法：缺少 ruleId / version 非正整数 / 幂等键过短', async () => {
    const handler = makeHandler();

    const missing = await handler.handle({ version: 1, operatorId: 'u', idempotencyKey: 'idem-key-0001' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler.handle({ ...validReq, version: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const badKey = await handler.handle({ ...validReq, idempotencyKey: 'short' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：同一幂等键返回首次结果且标记 replay', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validReq);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler.handle(validReq);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.approvedAt).toBe(first.data.approvedAt);
    expect(second.data.approvedBy).toBe(first.data.approvedBy);
  });

  it('版本不存在返回 RULE_VERSION_NOT_FOUND', async () => {
    const handler = makeHandler();
    const res = await handler.handle({ ...validReq, version: 9 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('RULE_VERSION_NOT_FOUND');
  });

  it('非 DRAFT 状态返回 RULE_VERSION_NOT_DRAFT', async () => {
    const handler = makeHandler([
      { ruleId: 'rule-1', version: 1, status: 'ARCHIVED', approvedAt: null, approvedBy: null },
    ]);
    const res = await handler.handle(validReq);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('RULE_VERSION_NOT_DRAFT');
  });

  it('fingerprint 稳定且随输入变化', () => {
    const a = fingerprint(validReq);
    const b = fingerprint({ ...validReq });
    const c = fingerprint({ ...validReq, version: 2 });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
