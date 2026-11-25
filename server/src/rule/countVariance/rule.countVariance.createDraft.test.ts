import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryCountVarianceRepo,
  createCountVarianceDraft,
  type CommandOutcome,
  type CreateDraftRequest,
  type HandlerDeps,
} from './rule.countVariance.createDraft.handler.js';

const DEFINITION_ID = '0f1c2f0a-4a1b-4c1d-9e2f-3a4b5c6d7e8f';
const UOM_ID = '11111111-1111-4111-8111-111111111111';
const LEGAL_ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const ITEM_ID = '66666666-6666-4666-8666-666666666666';
const PROFILE_ID = '44444444-4444-4444-8444-444444444444';
const MANIFEST_ID = '55555555-5555-4555-8555-555555555555';

const COMPLETED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface Harness {
  repo: InMemoryCountVarianceRepo;
  deps: HandlerDeps;
}

function makeHarness(options: { seed?: boolean; version?: string } = {}): Harness {
  const repo = new InMemoryCountVarianceRepo();
  if (options.seed !== false) {
    repo.seedDefinition({
      id: DEFINITION_ID,
      parameterFamily: 'countVariance',
      version: options.version ?? '7',
    });
  }
  let counter = 0;
  const deps: HandlerDeps = {
    repo,
    now: () => new Date('2025-03-04T08:09:10.123Z'),
    newId: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`;
    },
  };
  return { repo, deps };
}

function baseRequest(overrides: Partial<CreateDraftRequest> = {}): CreateDraftRequest {
  const base: CreateDraftRequest = {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'idem-count-variance-0001',
    businessDate: '2025-03-04',
    reason: '初始盘点差异规则草案',
    payload: {
      parameterFamily: 'countVariance',
      definition: { id: DEFINITION_ID, expectedVersion: '7' },
      profileAdoptionId: PROFILE_ID,
      engineManifestRevisionId: MANIFEST_ID,
      parameters: {
        tolerance: { value: '0.5', uomId: UOM_ID },
        movementWindowMinutes: 120,
        cutoffMethod: 'freeze',
        valuationMethod: 'approved_period_cost',
        lateEventHandling: 'review_required',
      },
      scope: {
        legalEntityIds: [LEGAL_ENTITY_ID],
        siteIds: [SITE_ID],
        itemIds: [ITEM_ID],
      },
    },
  };
  return { ...base, ...overrides };
}

function expectFailure(outcome: CommandOutcome): {
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  if (outcome.ok) {
    throw new Error(`期望失败结果，但得到了成功：${JSON.stringify(outcome.value)}`);
  }
  return outcome.error;
}

describe('rule.countVariance.createDraft', () => {
  it('正常路径：创建盘点差异规则草案并返回 completed 回执', async () => {
    const { repo, deps } = makeHarness();

    const outcome = await createCountVarianceDraft(baseRequest(), deps);
    if (!outcome.ok) {
      throw new Error(`期望成功结果，但得到了失败：${JSON.stringify(outcome.error)}`);
    }

    const response = outcome.value;
    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-count-variance-0001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-03-04T08:09:10.123000Z');
    expect(COMPLETED_AT_RE.test(response.receipt.completedAt)).toBe(true);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects.map((item) => item.objectType)).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.revisionRef.kind).toBe('cas');
      expect(affected.revisionRef.committedVersion).toBe('8');
    }

    expect(response.result.ruleVersion).toBe('8');
    expect(response.result.ruleRevisionId).toBe(response.receipt.affectedObjects[0]?.objectId);
    expect(repo.getDefinitionVersion(DEFINITION_ID)).toBe('8');
    expect(repo.countRevisions()).toBe(1);
    const storedRevision = repo.getRevision(response.result.ruleRevisionId);
    expect(storedRevision?.businessDate).toBe('2025-03-04');
    expect(storedRevision?.parameters.tolerance.value).toBe('0.5');
    expect(storedRevision?.scope?.legalEntityIds).toEqual([LEGAL_ENTITY_ID]);
  });

  it('参数非法：缺少 idempotencyKey 返回 INVALID_REQUEST 与字段路径', async () => {
    const { deps } = makeHarness();
    const withoutKey: Record<string, unknown> = { ...baseRequest() };
    delete withoutKey['idempotencyKey'];

    const outcome = await createCountVarianceDraft(withoutKey, deps);
    const error = expectFailure(outcome);

    expect(error.code).toBe('RULE_COUNT_VARIANCE_INVALID_REQUEST');
    expect(error.details?.path).toBe('$.idempotencyKey');
  });

  it('参数非法：tolerance.value 必须严格大于 0（领域守卫）', async () => {
    const { deps } = makeHarness();
    const request = baseRequest();
    request.payload.parameters.tolerance.value = '0';

    const outcome = await createCountVarianceDraft(request, deps);
    const error = expectFailure(outcome);

    expect(error.code).toBe('RULE_COUNT_VARIANCE_INVALID_REQUEST');
    expect(error.details?.path).toBe('$.payload.parameters.tolerance.value');
  });

  it('参数非法：拒绝契约之外的附加字段（additionalProperties=false）', async () => {
    const { deps } = makeHarness();
    const withExtra: Record<string, unknown> = { ...baseRequest(), unexpectedField: true };

    const outcome = await createCountVarianceDraft(withExtra, deps);
    const error = expectFailure(outcome);

    expect(error.code).toBe('RULE_COUNT_VARIANCE_INVALID_REQUEST');
    expect(error.details?.path).toBe('$.unexpectedField');
  });

  it('重复提交：相同幂等键 + 相同请求体返回 replayed=true 且不重复落库', async () => {
    const { repo, deps } = makeHarness();

    const first = await createCountVarianceDraft(baseRequest(), deps);
    if (!first.ok) {
      throw new Error(`首次提交应成功：${JSON.stringify(first.error)}`);
    }
    const second = await createCountVarianceDraft(baseRequest(), deps);
    if (!second.ok) {
      throw new Error(`重复提交应返回回放结果：${JSON.stringify(second.error)}`);
    }

    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.completedAt).toBe(first.value.receipt.completedAt);
    expect(second.value.result).toEqual(first.value.result);
    expect(repo.getDefinitionVersion(DEFINITION_ID)).toBe('8');
    expect(repo.countRevisions()).toBe(1);
  });

  it('重复提交：相同幂等键但请求体不同返回 IDEMPOTENCY_KEY_REUSED', async () => {
    const { deps } = makeHarness();

    const first = await createCountVarianceDraft(baseRequest(), deps);
    expect(first.ok).toBe(true);

    const conflicting = baseRequest({ reason: '另一个完全不同的提交理由' });
    const second = await createCountVarianceDraft(conflicting, deps);
    const error = expectFailure(second);

    expect(error.code).toBe('RULE_COUNT_VARIANCE_IDEMPOTENCY_KEY_REUSED');
    expect(error.details?.idempotencyKey).toBe('idem-count-variance-0001');
  });

  it('CAS 冲突：expectedVersion 与当前版本不一致返回 VERSION_CONFLICT', async () => {
    const { repo, deps } = makeHarness();
    const request = baseRequest({ idempotencyKey: 'idem-count-variance-0002' });
    request.payload.definition.expectedVersion = '5';

    const outcome = await createCountVarianceDraft(request, deps);
    const error = expectFailure(outcome);

    expect(error.code).toBe('RULE_COUNT_VARIANCE_VERSION_CONFLICT');
    expect(error.details?.currentVersion).toBe('7');
    expect(error.details?.expectedVersion).toBe('5');
    expect(repo.getDefinitionVersion(DEFINITION_ID)).toBe('7');
    expect(repo.countRevisions()).toBe(0);
  });

  it('定义不存在：返回 DEFINITION_NOT_FOUND', async () => {
    const { deps } = makeHarness({ seed: false });

    const outcome = await createCountVarianceDraft(baseRequest(), deps);
    const error = expectFailure(outcome);

    expect(error.code).toBe('RULE_COUNT_VARIANCE_DEFINITION_NOT_FOUND');
    expect(error.details?.definitionId).toBe(DEFINITION_ID);
  });
});
