import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  RuleCommandError,
  createRuleStore,
  createSubcontractLossCreateDraftHandler,
  parseCreateDraftRequest,
  toErrorBody,
} from './rule.subcontractLoss.createDraft.handler.js';

const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface RequestOverrides {
  idempotencyKey?: string;
  ruleId?: string;
  expectedVersion?: string;
  reason?: string;
  maximumLossRate?: string;
  absoluteMaximumValue?: string;
}

function buildRequest(overrides: RequestOverrides = {}) {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: overrides.idempotencyKey ?? randomUUID(),
    businessDate: '2025-03-04',
    reason: overrides.reason ?? '分包损耗初始规则草稿',
    payload: {
      parameterFamily: 'subcontractLoss',
      definition: {
        id: overrides.ruleId ?? randomUUID(),
        expectedVersion: overrides.expectedVersion ?? '1',
      },
      profileAdoptionId: randomUUID(),
      engineManifestRevisionId: randomUUID(),
      parameters: {
        maximumLossRate: overrides.maximumLossRate ?? '0.150000',
        absoluteMaximumLoss: {
          value: overrides.absoluteMaximumValue ?? '12.500000',
          uomId: randomUUID(),
        },
        recognition: 'measured',
        qualityResponsibility: 'shared_contract',
        compensationPolicyRevision: { id: randomUUID(), expectedVersion: 3 },
      },
      scope: { legalEntityIds: [randomUUID()] },
    },
  };
}

function buildHandler() {
  const store = createRuleStore();
  const handler = createSubcontractLossCreateDraftHandler({
    store,
    now: () => new Date('2025-03-04T08:00:00.123Z'),
    newId: () => randomUUID(),
  });
  return { store, handler };
}

describe('rule.subcontractLoss.createDraft', () => {
  it('正常路径：创建草稿并返回冻结契约要求的回执与结果', async () => {
    const { store, handler } = buildHandler();
    const request = buildRequest();

    const response = await handler(request);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe(request.idempotencyKey);
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-03-04T08:00:00.123000Z');
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);
    expect(response.receipt.receiptId).toMatch(/^[0-9a-f-]{36}$/);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects.map((item) => item.objectType).sort()).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.revisionRef.kind).toBe('cas');
      expect(affected.revisionRef.committedVersion).toMatch(/^[1-9][0-9]{0,18}$/);
    }

    // expectedVersion=1 作为基线，提交版本 = 2
    expect(response.result.ruleVersion).toBe('2');
    expect(store.rules.get(request.payload.definition.id)?.latestVersion).toBe(2n);
    expect(store.idempotency.size).toBe(1);

    const parsed = parseCreateDraftRequest(request);
    expect(parsed.definition.expectedVersion).toBe('1');
    expect(parsed.parameters.absoluteMaximumLoss.value).toBe('12.500000');
  });

  it('参数非法：字段缺失/格式非法/越界/未知字段均抛 INVALID_ARGUMENT 等错误码', async () => {
    const { handler } = buildHandler();

    const missingReason: Record<string, unknown> = buildRequest();
    delete missingReason.reason;
    await expect(handler(missingReason)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const missingKey: Record<string, unknown> = buildRequest();
    delete missingKey.idempotencyKey;
    await expect(handler(missingKey)).rejects.toMatchObject({ code: 'MISSING_IDEMPOTENCY_KEY' });

    const badUuid = buildRequest();
    badUuid.payload.definition.id = 'not-a-uuid';
    await expect(handler(badUuid)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const badDate = { ...buildRequest(), businessDate: '2025-02-30' };
    await expect(handler(badDate)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const extraKey: Record<string, unknown> = { ...buildRequest(), unexpected: true };
    await expect(handler(extraKey)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(handler(buildRequest({ absoluteMaximumValue: '0.000000' }))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await expect(handler(buildRequest({ maximumLossRate: '1234567.1' }))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const badVersion = buildRequest();
    badVersion.payload.definition.expectedVersion = '9223372036854775808';
    await expect(handler(badVersion)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const badFamily = buildRequest();
    badFamily.payload.parameterFamily = 'subcontractGain';
    await expect(handler(badFamily)).rejects.toMatchObject({
      code: 'UNSUPPORTED_PARAMETER_FAMILY',
    });

    const badSchema: Record<string, unknown> = {
      ...buildRequest(),
      schemaVersion: 'u21-native-rule-authoring.1',
    };
    await expect(handler(badSchema)).rejects.toMatchObject({
      code: 'UNSUPPORTED_SCHEMA_VERSION',
    });

    await expect(handler(extraKey)).rejects.toBeInstanceOf(RuleCommandError);
    try {
      await handler(extraKey);
    } catch (error) {
      const body = toErrorBody(error);
      expect(body.error.code).toBe('INVALID_ARGUMENT');
      expect(body.error.status).toBe(400);
      expect(body.error.details?.field).toBe('request.unexpected');
    }
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回同一回执并标记 replayed', async () => {
    const { store, handler } = buildHandler();
    const request = buildRequest();

    const first = await handler(request);
    const second = await handler(request);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.idempotencyKey).toBe(first.receipt.idempotencyKey);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);

    // 只落一条规则、一条幂等记录（未重复提交业务写入）
    expect(store.rules.size).toBe(1);
    expect(store.idempotency.size).toBe(1);

    const conflicting = { ...request, reason: '同一个 key 但内容不同' };
    await expect(handler(conflicting)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      status: 409,
    });
  });

  it('版本冲突：CAS 期望版本落后时抛 VERSION_CONFLICT，读到新版本后可继续提交', async () => {
    const { handler } = buildHandler();
    const ruleId = randomUUID();

    const first = await handler(buildRequest({ ruleId, expectedVersion: '1' }));
    expect(first.result.ruleVersion).toBe('2');

    await expect(handler(buildRequest({ ruleId, expectedVersion: '1' }))).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      status: 409,
    });

    const second = await handler(buildRequest({ ruleId, expectedVersion: '2' }));
    expect(second.result.ruleVersion).toBe('3');
    expect(second.receipt.affectedObjects).toHaveLength(2);
  });
});
