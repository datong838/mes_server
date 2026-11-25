import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  CommandError,
  createDraftHandler,
  InMemoryRuleEquivalenceRepo,
  parseCreateDraftRequest,
  type CreateDraftResponse,
} from './rule.equivalence.createDraft.handler.js';

const RULE_ID = '11111111-1111-4111-8111-111111111111';
const UOM_ID = '22222222-2222-4222-8222-222222222222';
const EVIDENCE_POLICY_ID = '33333333-3333-4333-8333-333333333333';
const LEGAL_ENTITY_ID = '44444444-4444-4444-8444-444444444444';
const SITE_ID = '55555555-5555-4555-8555-555555555555';
const CONTROL_OBJECT_ID = '66666666-6666-4666-8666-666666666666';

function buildPayload(): Record<string, unknown> {
  return {
    parameterFamily: 'equivalence',
    definition: { id: RULE_ID, expectedVersion: '1' },
    parameters: {
      purpose: 'statistics',
      direction: 'symmetric',
      quantityRatio: '1.000000',
      uom: { id: UOM_ID, expectedVersion: 3 },
      transitivity: 'explicit_only',
      evidencePolicyRevision: { id: EVIDENCE_POLICY_ID, expectedVersion: 2 },
    },
    scope: { legalEntityIds: [LEGAL_ENTITY_ID], siteIds: [SITE_ID] },
  };
}

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-06',
    reason: '创建等价规则草稿',
    payload: buildPayload(),
    ...overrides,
  };
}

function buildPayloadWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...buildPayload(), ...overrides };
}

function sequentialIds(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `${counter.toString().padStart(8, '0')}-0000-4000-8000-${counter.toString().padStart(12, '0')}`;
  };
}

function captureError(run: () => unknown): CommandError {
  let captured: unknown;
  try {
    run();
  } catch (error) {
    captured = error;
  }
  expect(captured).toBeInstanceOf(CommandError);
  return captured as CommandError;
}

describe('rule.equivalence.createDraft handler', () => {
  it('正常路径：创建等价规则草稿并返回 completed 回执（两个受影响对象）', () => {
    const repo = new InMemoryRuleEquivalenceRepo({ controlObjectId: CONTROL_OBJECT_ID });
    const handler = createDraftHandler({
      repo,
      now: () => new Date('2024-05-06T08:09:10.123Z'),
      newId: sequentialIds(),
    });

    const response: CreateDraftResponse = handler(buildRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-06T08:09:10.123000Z');
    expect(response.receipt.receiptId).toBe('00000001-0000-4000-8000-000000000001');
    expect(response.receipt.affectedObjects).toHaveLength(2);

    const revision = response.receipt.affectedObjects.find((item) => item.objectType === 'business_rule_revision');
    const control = response.receipt.affectedObjects.find((item) => item.objectType === 'rule_revision_control');

    expect(revision?.objectId).toBe(RULE_ID);
    expect(revision?.revisionRef).toEqual({ kind: 'cas', committedVersion: '2' });
    expect(control?.objectId).toBe(CONTROL_OBJECT_ID);
    expect(control?.revisionRef.committedVersion).toBe('1');
    expect(response.result).toEqual({ ruleRevisionId: RULE_ID, ruleVersion: '2' });
    expect(repo.getRevisionVersion(RULE_ID)).toBe('2');
  });

  it('参数非法：schemaVersion / uuid / 多余字段 / 比例格式 / 非对象入参均抛 VALIDATION_ERROR', () => {
    const handler = createDraftHandler({ newId: sequentialIds() });

    const wrongSchema = captureError(() => handler(buildRequest({ schemaVersion: 'u21-native-rule-authoring.1' })));
    expect(wrongSchema.code).toBe('VALIDATION_ERROR');

    const emptyReason = captureError(() => handler(buildRequest({ reason: '' })));
    expect(emptyReason.code).toBe('VALIDATION_ERROR');

    const badUuid = captureError(() =>
      handler(buildRequest({ payload: buildPayloadWith({ definition: { id: 'not-a-uuid', expectedVersion: '1' } }) })),
    );
    expect(badUuid.code).toBe('VALIDATION_ERROR');

    const extraField = captureError(() => handler({ ...buildRequest(), unexpected: true }));
    expect(extraField.code).toBe('VALIDATION_ERROR');

    const badRatio = captureError(() =>
      handler(
        buildRequest({
          payload: buildPayloadWith({
            parameters: {
              purpose: 'statistics',
              direction: 'symmetric',
              quantityRatio: '1.1234567',
              uom: { id: UOM_ID, expectedVersion: 3 },
              transitivity: 'explicit_only',
              evidencePolicyRevision: { id: EVIDENCE_POLICY_ID, expectedVersion: 2 },
            },
          }),
        }),
      ),
    );
    expect(badRatio.code).toBe('VALIDATION_ERROR');

    const badUomVersion = captureError(() =>
      handler(buildRequest({ payload: buildPayloadWith({ scope: { legalEntityIds: [] } }) })),
    );
    expect(badUomVersion.code).toBe('VALIDATION_ERROR');

    const parseError = captureError(() => parseCreateDraftRequest(null));
    expect(parseError.code).toBe('VALIDATION_ERROR');
  });

  it('重复提交：相同 idempotencyKey + 相同请求返回 replayed 回执且只推进一次版本', () => {
    const repo = new InMemoryRuleEquivalenceRepo({ controlObjectId: CONTROL_OBJECT_ID });
    const handler = createDraftHandler({
      repo,
      now: () => new Date('2024-05-06T08:09:10.123Z'),
      newId: sequentialIds(),
    });

    const first = handler(buildRequest());
    const second = handler(buildRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
    expect(repo.getRevisionVersion(RULE_ID)).toBe('2');
  });

  it('重复提交：相同 idempotencyKey 但请求体不同抛 IDEMPOTENCY_CONFLICT', () => {
    const repo = new InMemoryRuleEquivalenceRepo({ controlObjectId: CONTROL_OBJECT_ID });
    const handler = createDraftHandler({ repo, newId: sequentialIds() });

    handler(buildRequest());
    const conflict = captureError(() => handler(buildRequest({ reason: '另一个完全不同的理由' })));

    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(repo.getRevisionVersion(RULE_ID)).toBe('2');
  });

  it('版本冲突：expectedVersion 落后于当前版本抛 VERSION_CONFLICT，推进后可成功', () => {
    const repo = new InMemoryRuleEquivalenceRepo({ controlObjectId: CONTROL_OBJECT_ID });
    const handler = createDraftHandler({ repo, newId: sequentialIds() });

    handler(buildRequest());

    const conflict = captureError(() => handler(buildRequest({ idempotencyKey: 'idem-0002' })));
    expect(conflict.code).toBe('VERSION_CONFLICT');

    const advanced = handler(
      buildRequest({
        idempotencyKey: 'idem-0003',
        payload: buildPayloadWith({ definition: { id: RULE_ID, expectedVersion: '2' } }),
      }),
    );

    expect(advanced.result.ruleVersion).toBe('3');
    expect(repo.getRevisionVersion(RULE_ID)).toBe('3');
  });
});
