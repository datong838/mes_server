import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryRuleApprovalDelegationRepo,
  RuleApprovalDelegationError,
  assertValidCreateDraftResponse,
  handleRuleApprovalDelegationCreateDraft,
  parseCreateDraftRequest,
} from './rule.approvalDelegation.createDraft.handler.js';

const RULE_ID = '11111111-1111-4111-8111-111111111111';
const UOM_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE_POLICY_ID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE_POLICY_ID = '44444444-4444-4444-8444-444444444444';
const PROFILE_ADOPTION_ID = '55555555-5555-4555-8555-555555555555';
const ENGINE_MANIFEST_ID = '66666666-6666-4666-8666-666666666666';

function makeIdGenerator(): () => string {
  let sequence = 0;
  return () => {
    sequence += 1;
    return `77777777-7777-4777-8777-${String(sequence).padStart(12, '0')}`;
  };
}

function buildRequest(idempotencyKey = 'idem-0001', expectedVersion = '7'): Record<string, unknown> {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey,
    businessDate: '2025-03-04',
    reason: '新增审批代理规则草稿',
    payload: {
      parameterFamily: 'approvalDelegation',
      definition: { id: RULE_ID, expectedVersion },
      profileAdoptionId: PROFILE_ADOPTION_ID,
      engineManifestRevisionId: ENGINE_MANIFEST_ID,
      parameters: {
        roleSeparation: 'independent',
        delegationMaximumHours: 24,
        maximumQuantity: { value: '10.5', uomId: UOM_ID },
        maximumAmount: '1000.0000',
        currencyCode: 'CNY',
        scopePolicyRevision: { id: SCOPE_POLICY_ID, expectedVersion: 3 },
        exceptionEvidencePolicyRevision: { id: EVIDENCE_POLICY_ID, expectedVersion: 2 },
      },
    },
  };
}

describe('rule.approvalDelegation.createDraft', () => {
  it('正常路径：创建草稿返回双对象回执，业务版本按 CAS 递增', async () => {
    const repo = new InMemoryRuleApprovalDelegationRepo();
    const response = await handleRuleApprovalDelegationCreateDraft(buildRequest(), {
      repo,
      now: () => new Date('2025-03-04T01:02:03.456Z'),
      generateId: makeIdGenerator(),
    });

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.completedAt).toBe('2025-03-04T01:02:03.456000Z');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.affectedObjects.map((item) => item.objectType)).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    expect(response.receipt.affectedObjects[0]?.objectId).toBe(RULE_ID);
    expect(response.receipt.affectedObjects[0]?.revisionRef.committedVersion).toBe('8');
    expect(response.receipt.affectedObjects[1]?.revisionRef.committedVersion).toBe('1');
    expect(response.result.ruleRevisionId).toBe(RULE_ID);
    expect(response.result.ruleVersion).toBe('8');

    // 响应必须自洽于冻结 response schema
    expect(() => assertValidCreateDraftResponse(response)).not.toThrow();
  });

  it('参数非法：缺失/格式错误/未知字段/领域守卫均返回 INVALID_ARGUMENT', async () => {
    const repo = new InMemoryRuleApprovalDelegationRepo();

    await expect(handleRuleApprovalDelegationCreateDraft(null, { repo })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const missingKey = buildRequest();
    delete missingKey.idempotencyKey;
    await expect(handleRuleApprovalDelegationCreateDraft(missingKey, { repo })).rejects.toBeInstanceOf(
      RuleApprovalDelegationError,
    );

    const badUuid = buildRequest();
    (badUuid.payload as Record<string, unknown>).definition = { id: 'not-a-uuid', expectedVersion: '7' };
    await expect(handleRuleApprovalDelegationCreateDraft(badUuid, { repo })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const badCurrency = buildRequest();
    const badCurrencyParams = (badCurrency.payload as Record<string, unknown>).parameters as Record<string, unknown>;
    badCurrencyParams.currencyCode = 'cny';
    await expect(handleRuleApprovalDelegationCreateDraft(badCurrency, { repo })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const zeroQuantity = buildRequest();
    const zeroQuantityParams = (zeroQuantity.payload as Record<string, unknown>).parameters as Record<string, unknown>;
    zeroQuantityParams.maximumQuantity = { value: '0.000', uomId: UOM_ID };
    await expect(handleRuleApprovalDelegationCreateDraft(zeroQuantity, { repo })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const unknownTopLevel = buildRequest();
    unknownTopLevel.unexpectedField = 'x';
    await expect(handleRuleApprovalDelegationCreateDraft(unknownTopLevel, { repo })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const badDate = buildRequest();
    badDate.businessDate = '2025-02-30';
    await expect(handleRuleApprovalDelegationCreateDraft(badDate, { repo })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('重复提交：同一 idempotencyKey 命中幂等重放且不推进版本', async () => {
    const repo = new InMemoryRuleApprovalDelegationRepo();
    const dependencies = { repo, generateId: makeIdGenerator() };

    const first = await handleRuleApprovalDelegationCreateDraft(buildRequest('idem-dup', '7'), dependencies);
    const second = await handleRuleApprovalDelegationCreateDraft(buildRequest('idem-dup', '7'), dependencies);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(second.result.ruleVersion).toBe('8');

    // 重放未推进版本：下一次以 8 为 expectedVersion 仍可通过 CAS
    const third = await handleRuleApprovalDelegationCreateDraft(buildRequest('idem-dup-next', '8'), dependencies);
    expect(third.receipt.replayed).toBe(false);
    expect(third.result.ruleVersion).toBe('9');
  });

  it('幂等键冲突：同 key 不同请求体返回 IDEMPOTENCY_CONFLICT', async () => {
    const repo = new InMemoryRuleApprovalDelegationRepo();
    await handleRuleApprovalDelegationCreateDraft(buildRequest('idem-conflict'), { repo });

    const changed = buildRequest('idem-conflict');
    changed.reason = '另一个完全不同的原因';

    await expect(handleRuleApprovalDelegationCreateDraft(changed, { repo })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it('版本 CAS 冲突：expectedVersion 过期返回 VERSION_CONFLICT', async () => {
    const repo = new InMemoryRuleApprovalDelegationRepo();
    await handleRuleApprovalDelegationCreateDraft(buildRequest('idem-cas-1', '7'), { repo });

    await expect(
      handleRuleApprovalDelegationCreateDraft(buildRequest('idem-cas-2', '7'), { repo }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('parseCreateDraftRequest 只输出规范化后的白名单字段', () => {
    const parsed = parseCreateDraftRequest(buildRequest(' idem-normalize '));
    expect(parsed.schemaVersion).toBe('u21-native-rule-authoring.2');
    expect(parsed.idempotencyKey).toBe(' idem-normalize ');
    expect(parsed.payload.definition).toEqual({ id: RULE_ID, expectedVersion: '7' });
    expect(parsed.payload.parameters?.currencyCode).toBe('CNY');
    expect(parsed.payload.parameters?.maximumQuantity).toEqual({ value: '10.5', uomId: UOM_ID });
    expect(Object.keys(parsed).sort()).toEqual(['businessDate', 'idempotencyKey', 'payload', 'reason', 'schemaVersion']);
  });
});
