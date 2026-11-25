import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  RuleCommandError,
  SCHEMA_VERSION,
  createInMemoryProductionToleranceRepository,
  createProductionToleranceCreateDraftHandler,
  handleProductionToleranceCreateDraft,
  type CreateDraftHandler,
  type ProductionToleranceRepository,
  type RuleErrorCode,
} from './rule.productionTolerance.createDraft.handler.js';

const FIXED_NOW = new Date('2024-05-04T03:02:01.123Z');
const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const UOM_ID = '22222222-2222-4222-8222-222222222222';
const LEGAL_ENTITY_ID = '33333333-3333-4333-8333-333333333333';
const SITE_ID = '44444444-4444-4444-8444-444444444444';

interface TestRequest {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: string;
    definition: { id: string; expectedVersion: string };
    profileAdoptionId?: string;
    engineManifestRevisionId?: string;
    parameters: {
      overproductionRate: string;
      absoluteMaximum: { value: string; uomId: string };
      applicableTaskKinds: string[];
      exceptionMaximumDays: number;
      requireAdditionalApproval: boolean;
    };
    scope: { legalEntityIds: string[]; siteIds: string[] };
  };
}

function buildRequest(): TestRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-04',
    reason: 'establish production tolerance draft',
    payload: {
      parameterFamily: 'productionTolerance',
      definition: { id: DEFINITION_ID, expectedVersion: '1' },
      profileAdoptionId: '55555555-5555-4555-8555-555555555555',
      parameters: {
        overproductionRate: '0.05',
        absoluteMaximum: { value: '12.5', uomId: UOM_ID },
        applicableTaskKinds: ['first_production', 'rework'],
        exceptionMaximumDays: 3,
        requireAdditionalApproval: true,
      },
      scope: { legalEntityIds: [LEGAL_ENTITY_ID], siteIds: [SITE_ID] },
    },
  };
}

function sequentialIdFactory(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
  };
}

interface Harness {
  handler: CreateDraftHandler;
  repository: ProductionToleranceRepository;
}

function createHarness(): Harness {
  const repository = createInMemoryProductionToleranceRepository();
  const handler = createProductionToleranceCreateDraftHandler({
    repository,
    now: () => new Date(FIXED_NOW.getTime()),
    newId: sequentialIdFactory(),
  });
  return { handler, repository };
}

function withoutKey(source: unknown, key: string): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  delete clone[key];
  return clone;
}

async function expectRuleError(pending: Promise<unknown>, code: RuleErrorCode): Promise<RuleCommandError> {
  try {
    await pending;
  } catch (error) {
    expect(error).toBeInstanceOf(RuleCommandError);
    const ruleError = error as RuleCommandError;
    expect(ruleError.code).toBe(code);
    return ruleError;
  }
  throw new Error(`expected RuleCommandError with code ${code}, but the call resolved`);
}

describe('rule.productionTolerance.createDraft - 正常路径', () => {
  it('创建草稿：返回 completed 回执与两个 CAS 提交对象', async () => {
    const { handler, repository } = createHarness();
    const response = await handler.handle(buildRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.completedAt).toBe('2024-05-04T03:02:01.123000Z');

    const objects = response.receipt.affectedObjects;
    expect(objects).toHaveLength(2);
    expect(objects.map((item) => item.objectType)).toEqual(['business_rule_revision', 'rule_revision_control']);
    expect(objects[0]!.revisionRef).toEqual({ kind: 'cas', committedVersion: '2' });
    expect(objects[1]!.revisionRef).toEqual({ kind: 'cas', committedVersion: '2' });

    expect(response.result.ruleVersion).toBe('2');
    expect(response.result.ruleRevisionId).toBe(objects[0]!.objectId);

    const stored = await repository.findRevisionById(response.result.ruleRevisionId);
    expect(stored).toBeDefined();
    expect(stored!.status).toBe('draft');
    expect(stored!.ruleControlId).toBe(objects[1]!.objectId);
    expect(stored!.parameters.absoluteMaximum.uomId).toBe(UOM_ID);
    expect(stored!.parameters.applicableTaskKinds).toEqual(['first_production', 'rework']);
    expect(await repository.getCommittedVersion(DEFINITION_ID)).toBe('2');
  });

  it('版本推进：expectedVersion 追上已提交版本后可再次创建', async () => {
    const { handler } = createHarness();
    const first = await handler.handle(buildRequest());

    const next = buildRequest();
    next.idempotencyKey = 'idem-0002';
    next.payload.definition.expectedVersion = first.result.ruleVersion;
    const second = await handler.handle(next);

    expect(second.receipt.replayed).toBe(false);
    expect(second.result.ruleVersion).toBe('3');
    expect(second.receipt.affectedObjects[0]!.revisionRef.committedVersion).toBe('3');
    expect(second.result.ruleRevisionId).not.toBe(first.result.ruleRevisionId);
  });
});

describe('rule.productionTolerance.createDraft - 参数非法', () => {
  it('请求不是对象时抛 E_INVALID_ARGUMENT', async () => {
    const { handler } = createHarness();
    await expectRuleError(handler.handle(null), 'E_INVALID_ARGUMENT');
    await expectRuleError(handler.handle('not-an-object'), 'E_INVALID_ARGUMENT');
    await expectRuleError(handleProductionToleranceCreateDraft(undefined), 'E_INVALID_ARGUMENT');
  });

  it('缺少必填 reason 时抛 E_INVALID_ARGUMENT', async () => {
    const { handler } = createHarness();
    await expectRuleError(handler.handle(withoutKey(buildRequest(), 'reason')), 'E_INVALID_ARGUMENT');
  });

  it('uomId 不是 UUID 时抛 E_INVALID_ARGUMENT', async () => {
    const { handler } = createHarness();
    const request = buildRequest();
    request.payload.parameters.absoluteMaximum.uomId = 'not-a-uuid';
    const error = await expectRuleError(handler.handle(request), 'E_INVALID_ARGUMENT');
    expect(error.details.field).toBe('request.payload.parameters.absoluteMaximum.uomId');
  });

  it('schemaVersion 不匹配时抛 E_SCHEMA_VERSION_UNSUPPORTED', async () => {
    const { handler } = createHarness();
    const request = buildRequest();
    request.schemaVersion = 'u21-native-rule-authoring.1';
    await expectRuleError(handler.handle(request), 'E_SCHEMA_VERSION_UNSUPPORTED');
  });

  it('parameterFamily 不匹配时抛 E_PARAMETER_FAMILY_MISMATCH', async () => {
    const { handler } = createHarness();
    const request = buildRequest();
    request.payload.parameterFamily = 'otherFamily';
    await expectRuleError(handler.handle(request), 'E_PARAMETER_FAMILY_MISMATCH');
  });

  it('absoluteMaximum.value 为 0 时触发领域守卫 E_DOMAIN_GUARD', async () => {
    const { handler } = createHarness();
    const request = buildRequest();
    request.payload.parameters.absoluteMaximum.value = '0.000000';
    await expectRuleError(handler.handle(request), 'E_DOMAIN_GUARD');
  });
});

describe('rule.productionTolerance.createDraft - 幂等', () => {
  it('相同 idempotencyKey 与相同载荷重放，且不推进版本', async () => {
    const { handler, repository } = createHarness();
    const first = await handler.handle(buildRequest());
    const second = await handler.handle(buildRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
    expect(await repository.getCommittedVersion(DEFINITION_ID)).toBe('2');
  });

  it('相同 idempotencyKey 不同载荷时抛 E_IDEMPOTENCY_CONFLICT', async () => {
    const { handler } = createHarness();
    await handler.handle(buildRequest());

    const conflicting = buildRequest();
    conflicting.reason = 'another reason for the same key';
    await expectRuleError(handler.handle(conflicting), 'E_IDEMPOTENCY_CONFLICT');
  });

  it('版本冲突：expectedVersion 落后于已提交版本时抛 E_VERSION_CONFLICT', async () => {
    const { handler, repository } = createHarness();
    await handler.handle(buildRequest());

    const stale = buildRequest();
    stale.idempotencyKey = 'idem-0003';
    const error = await expectRuleError(handler.handle(stale), 'E_VERSION_CONFLICT');
    expect(error.details.expected).toBe('2');
    expect(error.details.received).toBe('1');
    expect(await repository.getCommittedVersion(DEFINITION_ID)).toBe('2');
  });
});
