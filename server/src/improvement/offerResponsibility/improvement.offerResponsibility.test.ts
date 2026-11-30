import { describe, expect, it } from 'vitest';
import {
  InMemoryOfferResponsibilityRepo,
  offerResponsibilityHandler,
  validateRequest,
} from './improvement.offerResponsibility.handler.js';

describe('improvement.offerResponsibility', () => {
  it('正常路径：登记责任归属并返回记录', async () => {
    const repo = new InMemoryOfferResponsibilityRepo();
    const result = await offerResponsibilityHandler(
      {
        improvementId: 'imp-001',
        responsibilityKind: 'owner',
        partyId: 'user-42',
        partyName: '张三',
        note: '负责整改',
        requestId: 'req-001',
      },
      repo,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.code).toBe('OK');
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.data.improvementId).toBe('imp-001');
    expect(result.value.data.responsibilityKind).toBe('owner');
    expect(result.value.data.partyId).toBe('user-42');
    expect(result.value.data.partyName).toBe('张三');
    expect(result.value.data.requestId).toBe('req-001');
    expect(typeof result.value.data.id).toBe('string');
  });

  it('参数非法：缺少必填字段或非法 kind 时返回错误码', async () => {
    const missing = validateRequest({ responsibilityKind: 'owner', partyId: 'user-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
      expect(missing.error.details?.field).toBe('improvementId');
    }

    const badKind = validateRequest({ improvementId: 'imp-1', responsibilityKind: 'nobody', partyId: 'user-1' });
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) {
      expect(badKind.error.code).toBe('INVALID_KIND');
    }

    const notObject = await offerResponsibilityHandler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：相同 requestId 幂等返回同一条记录', async () => {
    const repo = new InMemoryOfferResponsibilityRepo();
    const payload = {
      improvementId: 'imp-002',
      responsibilityKind: 'assignee' as const,
      partyId: 'user-7',
      requestId: 'req-dup',
    };

    const first = await offerResponsibilityHandler(payload, repo);
    const second = await offerResponsibilityHandler(payload, repo);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.value.idempotentReplay).toBe(false);
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.data.id).toBe(first.value.data.id);
    expect(second.value.data.requestId).toBe('req-dup');
  });
});
