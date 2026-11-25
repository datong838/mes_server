import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryRuleDemandRepository,
  RESULT_KIND,
  RuleDemandCommandError,
  SCHEMA_VERSION,
  handleCreateDemandDraft,
  type CreateDemandDraftCommand,
  type CreateDemandDraftResponse,
} from './rule.demand.createDraft.handler.js';

const LEGAL_ENTITY_ID = '11111111-1111-4111-8111-111111111111';
const SITE_ID = '22222222-2222-4222-8222-222222222222';
const UOM_ID = '33333333-3333-4333-8333-333333333333';
const DEFINITION_ID = '44444444-4444-4444-8444-444444444444';
const PROFILE_ADOPTION_ID = '55555555-5555-4555-8555-555555555555';
const ENGINE_MANIFEST_ID = '66666666-6666-4666-8666-666666666666';

const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function buildCommand(): CreateDemandDraftCommand {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-demand-0001',
    businessDate: '2024-05-06',
    reason: '起草需求授权规则初稿',
    payload: {
      parameterFamily: 'demand',
      definition: { id: DEFINITION_ID, expectedVersion: '1' },
      profileAdoptionId: PROFILE_ADOPTION_ID,
      engineManifestRevisionId: ENGINE_MANIFEST_ID,
      parameters: {
        authorizationMode: 'approved_stock',
        maximumAuthorizedQuantity: { value: '10.5', uomId: UOM_ID },
        validityDays: 30,
        allowPartialConversion: true,
        conversionOrder: 'due_date',
      },
      scope: { legalEntityIds: [LEGAL_ENTITY_ID], siteIds: [SITE_ID], itemIds: [] },
    },
  };
}

function cloneCommand(): CreateDemandDraftCommand {
  return JSON.parse(JSON.stringify(buildCommand())) as CreateDemandDraftCommand;
}

function expectErrorCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RuleDemandCommandError);
    expect((error as RuleDemandCommandError).code).toBe(code);
    return;
  }
  throw new Error(`期望抛出 ${code}，但实际没有抛出异常`);
}

describe('rule.demand.createDraft handler', () => {
  it('正常路径：起草 demand 规则版本并返回 completed 回执', () => {
    const repo = new InMemoryRuleDemandRepository();
    const fixedNow = new Date('2024-05-06T01:02:03.456Z');

    const response = handleCreateDemandDraft(buildCommand(), repo, () => fixedNow);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe(RESULT_KIND);
    expect(response.receipt.idempotencyKey).toBe('idem-demand-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.receiptId).toMatch(UUID_PATTERN);
    expect(response.receipt.completedAt).toBe('2024-05-06T01:02:03.456000Z');
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);

    expect(response.result.ruleRevisionId).toMatch(UUID_PATTERN);
    expect(response.result.ruleVersion).toBe('2');

    expect(response.receipt.affectedObjects).toHaveLength(2);
    const objectTypes = response.receipt.affectedObjects.map((item) => item.objectType);
    expect(objectTypes).toContain('business_rule_revision');
    expect(objectTypes).toContain('rule_revision_control');
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.objectId).toMatch(UUID_PATTERN);
      expect(affected.revisionRef.kind).toBe('cas');
      expect(affected.revisionRef.committedVersion).toBe('2');
    }

    expect(repo.currentVersion(`rule:${DEFINITION_ID}`)).toBe('2');
  });

  it('参数非法：schemaVersion / reason / 数量 / uuid / 额外字段 / 日期 均被拒绝', () => {
    const repo = new InMemoryRuleDemandRepository();

    const wrongVersion = cloneCommand() as unknown as Record<string, unknown>;
    wrongVersion['schemaVersion'] = 'u21-native-rule-authoring.1';
    expectErrorCode(() => handleCreateDemandDraft(wrongVersion, repo), 'UNSUPPORTED_SCHEMA_VERSION');

    const emptyReason = cloneCommand();
    emptyReason.reason = '';
    expectErrorCode(() => handleCreateDemandDraft(emptyReason, repo), 'INVALID_ARGUMENT');

    const zeroQuantity = cloneCommand();
    zeroQuantity.payload.parameters.maximumAuthorizedQuantity = { value: '0', uomId: UOM_ID };
    expectErrorCode(() => handleCreateDemandDraft(zeroQuantity, repo), 'INVALID_ARGUMENT');

    const illegalUom = cloneCommand();
    illegalUom.payload.parameters.maximumAuthorizedQuantity = { value: '1', uomId: 'not-a-uuid' };
    expectErrorCode(() => handleCreateDemandDraft(illegalUom, repo), 'INVALID_ARGUMENT');

    const emptyScope = cloneCommand();
    emptyScope.payload.scope.legalEntityIds = [];
    expectErrorCode(() => handleCreateDemandDraft(emptyScope, repo), 'INVALID_ARGUMENT');

    const duplicatedScope = cloneCommand();
    duplicatedScope.payload.scope.legalEntityIds = [LEGAL_ENTITY_ID, LEGAL_ENTITY_ID];
    expectErrorCode(() => handleCreateDemandDraft(duplicatedScope, repo), 'INVALID_ARGUMENT');

    const badDate = cloneCommand();
    badDate.businessDate = '2024-02-30';
    expectErrorCode(() => handleCreateDemandDraft(badDate, repo), 'INVALID_ARGUMENT');

    const extraField = cloneCommand() as unknown as Record<string, unknown>;
    extraField['unexpected'] = true;
    expectErrorCode(() => handleCreateDemandDraft(extraField, repo), 'INVALID_ARGUMENT');

    const missingPayload = cloneCommand() as unknown as Record<string, unknown>;
    delete missingPayload['payload'];
    expectErrorCode(() => handleCreateDemandDraft(missingPayload, repo), 'INVALID_ARGUMENT');

    expect(repo.currentVersion(`rule:${DEFINITION_ID}`)).toBeUndefined();
  });

  it('重复提交：同一 idempotencyKey 且请求一致时重放同一回执并标记 replayed', () => {
    const repo = new InMemoryRuleDemandRepository();
    const now = (): Date => new Date('2024-05-06T01:02:03.456Z');

    const first = handleCreateDemandDraft(buildCommand(), repo, now);
    const second = handleCreateDemandDraft(buildCommand(), repo, now);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.ruleRevisionId).toBe(first.result.ruleRevisionId);
    expect(second.result.ruleVersion).toBe(first.result.ruleVersion);
    expect(repo.currentVersion(`rule:${DEFINITION_ID}`)).toBe('2');
  });

  it('重复提交：同一 idempotencyKey 但请求体不同时报 IDEMPOTENCY_CONFLICT', () => {
    const repo = new InMemoryRuleDemandRepository();
    handleCreateDemandDraft(buildCommand(), repo);

    const mutated = cloneCommand();
    mutated.reason = '不同的变更原因';
    expectErrorCode(() => handleCreateDemandDraft(mutated, repo), 'IDEMPOTENCY_CONFLICT');
  });

  it('版本冲突：不同 idempotencyKey 复用过期 expectedVersion 时报 VERSION_CONFLICT', () => {
    const repo = new InMemoryRuleDemandRepository();
    handleCreateDemandDraft(buildCommand(), repo);

    const stale = cloneCommand();
    stale.idempotencyKey = 'idem-demand-0002';
    expectErrorCode(() => handleCreateDemandDraft(stale, repo), 'VERSION_CONFLICT');

    const fresh = cloneCommand();
    fresh.idempotencyKey = 'idem-demand-0003';
    fresh.payload.definition.expectedVersion = '2';
    const response: CreateDemandDraftResponse = handleCreateDemandDraft(fresh, repo);
    expect(response.receipt.replayed).toBe(false);
    expect(response.result.ruleVersion).toBe('3');
  });
});
