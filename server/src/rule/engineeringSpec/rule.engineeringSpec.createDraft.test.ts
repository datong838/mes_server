import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  createCreateDraftHandler,
  isPositiveBigintString,
} from './rule.engineeringSpec.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';

function makeIdGenerator(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `22222222-2222-4222-8222-${String(counter).padStart(12, '0')}`;
  };
}

function createHandler() {
  return createCreateDraftHandler({
    now: () => new Date('2024-05-01T08:30:15.250Z'),
    newId: makeIdGenerator(),
  });
}

function baseRequest() {
  return {
    schemaVersion: 'u21-native-engineering-customer-authoring.1',
    idempotencyKey: 'idem-2024-0001',
    businessDate: '2024-05-01',
    reason: '建立工程规格草案',
    payload: {
      parameterFamily: 'engineeringSpec',
      definition: { id: DEFINITION_ID, expectedVersion: '1' },
      parameters: {
        requiredBuiltinFieldCodes: ['alloyGrade', 'temper'],
        requireDrawing: true,
      },
    },
  };
}

describe('rule.engineeringSpec.createDraft', () => {
  it('正常路径：创建草案并返回 completed 回执', async () => {
    const handler = createHandler();
    const result = await handler.handle(baseRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success result');

    const response = result.value;
    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-2024-0001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-01T08:30:15.250000Z');

    expect(response.result.ruleRevisionId).toBe(DEFINITION_ID);
    expect(response.result.ruleVersion).toBe('2');

    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects[0].objectType).toBe('business_rule_revision');
    expect(response.receipt.affectedObjects[0].objectId).toBe(DEFINITION_ID);
    expect(response.receipt.affectedObjects[0].revisionRef.committedVersion).toBe('2');
    expect(response.receipt.affectedObjects[1].objectType).toBe('rule_revision_control');
    expect(response.receipt.affectedObjects[1].revisionRef.committedVersion).toBe('1');
  });

  it('参数非法：返回 INVALID_ARGUMENT 并给出字段路径', async () => {
    const handler = createHandler();
    const result = await handler.handle({
      schemaVersion: 'wrong-schema-version',
      idempotencyKey: '',
      businessDate: '2024-02-30',
      reason: '',
      payload: {
        parameterFamily: 'otherFamily',
        definition: { id: 'not-a-uuid', expectedVersion: '0' },
        unexpectedExtra: true,
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure result');

    expect(result.error.code).toBe('INVALID_ARGUMENT');
    const paths = (result.error.details ?? []).map((issue) => issue.path);
    expect(paths).toContain('schemaVersion');
    expect(paths).toContain('idempotencyKey');
    expect(paths).toContain('businessDate');
    expect(paths).toContain('payload.parameterFamily');
    expect(paths).toContain('payload.definition.id');
    expect(paths).toContain('payload.definition.expectedVersion');
    expect(paths).toContain('payload.unexpectedExtra');
  });

  it('参数非法：非对象请求体被拒绝', async () => {
    const handler = createHandler();
    const result = await handler.handle(null);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure result');
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.[0]?.path).toBe('$');
  });

  it('重复提交：同 idempotencyKey 同载荷回放首次结果', async () => {
    const handler = createHandler();
    const first = await handler.handle(baseRequest());
    const second = await handler.handle(baseRequest());

    if (!first.ok || !second.ok) throw new Error('expected both calls to succeed');

    expect(first.value.receipt.replayed).toBe(false);
    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.completedAt).toBe(first.value.receipt.completedAt);
    expect(second.value.result.ruleRevisionId).toBe(first.value.result.ruleRevisionId);
    expect(second.value.result.ruleVersion).toBe('2');
  });

  it('重复提交：同 idempotencyKey 但载荷不同返回 IDEMPOTENCY_CONFLICT', async () => {
    const handler = createHandler();
    const first = await handler.handle(baseRequest());
    expect(first.ok).toBe(true);

    const changed = baseRequest();
    changed.reason = '更换了提交理由';
    const second = await handler.handle(changed);

    expect(second.ok).toBe(false);
    if (second.ok) throw new Error('expected idempotency conflict');
    expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('CAS：不同幂等键但期望版本落后返回 VERSION_CONFLICT', async () => {
    const handler = createHandler();
    const first = await handler.handle(baseRequest());
    expect(first.ok).toBe(true);

    const stale = baseRequest();
    stale.idempotencyKey = 'idem-2024-0002';
    const second = await handler.handle(stale);

    expect(second.ok).toBe(false);
    if (second.ok) throw new Error('expected version conflict');
    expect(second.error.code).toBe('VERSION_CONFLICT');
    expect(second.error.details?.[0]?.path).toBe('payload.definition.expectedVersion');
  });

  it('边界：期望版本已达 BIGINT 上界时返回 RANGE_OVERFLOW', async () => {
    const handler = createHandler();
    const request = baseRequest();
    request.payload.definition.expectedVersion = '9223372036854775807';

    const result = await handler.handle(request);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected range overflow');
    expect(result.error.code).toBe('RANGE_OVERFLOW');
  });

  it('工具：正 BIGINT 十进制字符串校验', () => {
    expect(isPositiveBigintString('1')).toBe(true);
    expect(isPositiveBigintString('9223372036854775807')).toBe(true);
    expect(isPositiveBigintString('9223372036854775808')).toBe(false);
    expect(isPositiveBigintString('0')).toBe(false);
    expect(isPositiveBigintString('01')).toBe(false);
    expect(isPositiveBigintString('1.5')).toBe(false);
  });
});
