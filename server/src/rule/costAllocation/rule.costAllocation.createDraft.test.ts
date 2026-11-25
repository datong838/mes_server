import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  COMPLETED_AT_PATTERN,
  RuleCommandError,
  createCostAllocationCreateDraftHandler,
  type CreateDraftCostAllocationResponse,
} from './rule.costAllocation.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const MANIFEST_ID = '33333333-3333-4333-8333-333333333333';
const UOM_ID = '44444444-4444-4444-8444-444444444444';
const JOINT_ID = '55555555-5555-4555-8555-555555555555';
const REWORK_ID = '66666666-6666-4666-8666-666666666666';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/;

const fixedNow = (): Date => new Date('2025-03-31T10:20:30.456Z');

function makeIdFactory(): () => string {
  let counter = 1;
  return (): string => {
    const suffix = counter.toString(16).padStart(12, '0');
    counter += 1;
    return `00000000-0000-4000-8000-${suffix}`;
  };
}

function makeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'idem-cost-alloc-0001',
    businessDate: '2025-03-31',
    reason: '2025-03 月末成本归集规则草稿（material/labor/energy）',
    payload: {
      parameterFamily: 'costAllocation',
      definition: { id: DEFINITION_ID, expectedVersion: '7' },
      profileAdoptionId: PROFILE_ID,
      engineManifestRevisionId: MANIFEST_ID,
      parameters: {
        includedSources: ['material', 'labor', 'energy'],
        denominatorKind: 'accepted_quantity',
        denominatorUom: { id: UOM_ID, expectedVersion: 3 },
        wipTreatment: 'carry_forward',
        jointProductAllocationRevision: { id: JOINT_ID, expectedVersion: 2 },
        reworkPolicyRevision: { id: REWORK_ID, expectedVersion: 5 },
      },
    },
  };
  return { ...base, ...overrides };
}

function withPayload(patch: Record<string, unknown>): Record<string, unknown> {
  const base = makeRequest();
  const payload = { ...(base['payload'] as Record<string, unknown>), ...patch };
  return { ...base, payload };
}

function withDefinition(patch: Record<string, unknown>): Record<string, unknown> {
  const base = makeRequest();
  const payload = base['payload'] as Record<string, unknown>;
  const definition = { ...(payload['definition'] as Record<string, unknown>), ...patch };
  return { ...base, payload: { ...payload, definition } };
}

function withParameters(patch: Record<string, unknown>): Record<string, unknown> {
  const base = makeRequest();
  const payload = base['payload'] as Record<string, unknown>;
  const parameters = { ...(payload['parameters'] as Record<string, unknown>), ...patch };
  return { ...base, payload: { ...payload, parameters } };
}

async function captureError(run: () => Promise<unknown>): Promise<RuleCommandError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof RuleCommandError) {
      return error;
    }
    throw error;
  }
  throw new Error('期望抛出 RuleCommandError，但调用成功返回');
}

/** 对齐冻结 response schema 的结构断言（additionalProperties=false / uuid / 微秒时间戳）。 */
function assertResponseContract(response: CreateDraftCostAllocationResponse): void {
  expect(Object.keys(response).sort()).toEqual(['receipt', 'result', 'status']);
  expect(response.status).toBe('completed');

  expect(Object.keys(response.receipt).sort()).toEqual([
    'affectedObjects',
    'commandCode',
    'completedAt',
    'idempotencyKey',
    'receiptId',
    'replayed',
    'resultKind',
  ]);
  expect(Object.keys(response.result).sort()).toEqual(['ruleRevisionId', 'ruleVersion']);

  expect(UUID_RE.test(response.receipt.receiptId)).toBe(true);
  expect(UUID_RE.test(response.result.ruleRevisionId)).toBe(true);
  expect(COMPLETED_AT_PATTERN.test(response.receipt.completedAt)).toBe(true);
  expect(POSITIVE_BIGINT_RE.test(response.result.ruleVersion)).toBe(true);

  expect(response.receipt.affectedObjects).toHaveLength(2);
  for (const affected of response.receipt.affectedObjects) {
    expect(Object.keys(affected).sort()).toEqual(['objectId', 'objectType', 'revisionRef']);
    expect(Object.keys(affected.revisionRef).sort()).toEqual(['committedVersion', 'kind']);
    expect(UUID_RE.test(affected.objectId)).toBe(true);
    expect(affected.revisionRef.kind).toBe('cas');
    expect(POSITIVE_BIGINT_RE.test(affected.revisionRef.committedVersion)).toBe(true);
  }

  const objectTypes = response.receipt.affectedObjects.map((item) => item.objectType);
  expect(new Set(objectTypes).size).toBe(2);
  expect(objectTypes).toContain('business_rule_revision');
  expect(objectTypes).toContain('rule_revision_control');
}

describe('rule.costAllocation.createDraft', () => {
  it('正常路径：创建成本归集规则草稿并返回完整回执', async () => {
    const handler = createCostAllocationCreateDraftHandler({ newId: makeIdFactory(), now: fixedNow });

    const response = await handler(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-cost-alloc-0001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-03-31T10:20:30.456000Z');

    expect(response.receipt.affectedObjects.map((item) => item.objectType)).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.revisionRef.kind).toBe('cas');
      expect(affected.revisionRef.committedVersion).toBe('8');
    }

    expect(response.result.ruleVersion).toBe('8');
    expect(response.result.ruleRevisionId).toBe(response.receipt.affectedObjects[0]!.objectId);
    expect(response.receipt.affectedObjects[1]!.objectId).not.toBe(response.result.ruleRevisionId);

    assertResponseContract(response);
  });

  it('响应结构符合冻结契约（字段集合 / uuid / 微秒时间戳 / CAS 引用）', async () => {
    const handler = createCostAllocationCreateDraftHandler({ newId: makeIdFactory(), now: fixedNow });

    const response = await handler(withDefinition({ expectedVersion: '41' }));

    assertResponseContract(response);
    expect(response.result.ruleVersion).toBe('42');
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.revisionRef.committedVersion).toBe('42');
    }
  });

  it('参数非法：逐字段返回明确错误码', async () => {
    const handler = createCostAllocationCreateDraftHandler({ newId: makeIdFactory(), now: fixedNow });

    const invalidCases: Array<[string, unknown, string, number]> = [
      ['请求体不是对象', null, 'INVALID_REQUEST', 400],
      ['未知根字段', { ...makeRequest(), extraField: true }, 'INVALID_REQUEST', 400],
      [
        'schemaVersion 不符',
        makeRequest({ schemaVersion: 'u21-native-rule-authoring.1' }),
        'INVALID_SCHEMA_VERSION',
        400,
      ],
      ['idempotencyKey 为空', makeRequest({ idempotencyKey: '' }), 'INVALID_IDEMPOTENCY_KEY', 400],
      [
        'idempotencyKey 超长',
        makeRequest({ idempotencyKey: 'x'.repeat(129) }),
        'INVALID_IDEMPOTENCY_KEY',
        400,
      ],
      ['businessDate 非法日期', makeRequest({ businessDate: '2025-02-30' }), 'INVALID_BUSINESS_DATE', 400],
      ['businessDate 非 ISO', makeRequest({ businessDate: '2025/03/31' }), 'INVALID_BUSINESS_DATE', 400],
      ['reason 为空串', makeRequest({ reason: '' }), 'INVALID_REASON', 400],
      ['payload 缺失', makeRequest({ payload: null }), 'INVALID_PAYLOAD', 400],
      ['parameterFamily 错误', withPayload({ parameterFamily: 'taxAllocation' }), 'INVALID_PAYLOAD', 400],
      ['profileAdoptionId 非 UUID', withPayload({ profileAdoptionId: 'not-a-uuid' }), 'INVALID_PAYLOAD', 400],
      ['definition.id 非 UUID', withDefinition({ id: 'not-a-uuid' }), 'INVALID_DEFINITION', 400],
      ['expectedVersion 为 JS number', withDefinition({ expectedVersion: 7 }), 'INVALID_DEFINITION', 400],
      ['expectedVersion 为 0', withDefinition({ expectedVersion: '0' }), 'INVALID_DEFINITION', 400],
      ['expectedVersion 带前导零', withDefinition({ expectedVersion: '07' }), 'INVALID_DEFINITION', 400],
      [
        'expectedVersion 超 BIGINT 上界',
        withDefinition({ expectedVersion: '9223372036854775808' }),
        'INVALID_DEFINITION',
        400,
      ],
      ['includedSources 为空', withParameters({ includedSources: [] }), 'INVALID_PARAMETERS', 400],
      [
        'includedSources 非法枚举',
        withParameters({ includedSources: ['material', 'freight'] }),
        'INVALID_PARAMETERS',
        400,
      ],
      [
        'denominatorKind 非法',
        withParameters({ denominatorKind: 'picked_quantity' }),
        'INVALID_PARAMETERS',
        400,
      ],
      [
        'denominatorUom.expectedVersion 非正',
        withParameters({ denominatorUom: { id: UOM_ID, expectedVersion: 0 } }),
        'INVALID_PARAMETERS',
        400,
      ],
      [
        'wipTreatment 非法',
        withParameters({ wipTreatment: 'ignore_wip' }),
        'INVALID_PARAMETERS',
        400,
      ],
    ];

    for (const [name, request, code, httpStatus] of invalidCases) {
      const error = await captureError(() => handler(request));
      expect(error.name, name).toBe('RuleCommandError');
      expect(error.code, name).toBe(code);
      expect(error.httpStatus, name).toBe(httpStatus);
    }
  });

  it('重复提交（幂等）：相同 idempotencyKey 回放同一回执且不新建版本', async () => {
    const handler = createCostAllocationCreateDraftHandler({ newId: makeIdFactory(), now: fixedNow });
    const request = makeRequest();

    const first = await handler(request);
    const second = await handler(request);
    const third = await handler(makeRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(third.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
    expect(second.result.ruleVersion).toBe('8');
  });

  it('重复提交（幂等冲突）：同 key 不同请求体返回 IDEMPOTENCY_CONFLICT/409', async () => {
    const handler = createCostAllocationCreateDraftHandler({ newId: makeIdFactory(), now: fixedNow });
    await handler(makeRequest());

    const error = await captureError(() =>
      handler(makeRequest({ reason: '同一幂等键但语义完全不同的说明' })),
    );

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details['idempotencyKey']).toBe('idem-cost-alloc-0001');
  });

  it('CAS 版本溢出：expectedVersion 已达 BIGINT 上限时返回 VERSION_OVERFLOW/409', async () => {
    const handler = createCostAllocationCreateDraftHandler({ newId: makeIdFactory(), now: fixedNow });

    const error = await captureError(() =>
      handler(withDefinition({ expectedVersion: '9223372036854775807' })),
    );

    expect(error.code).toBe('VERSION_OVERFLOW');
    expect(error.httpStatus).toBe(409);
  });
});
