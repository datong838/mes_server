import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  RuleCommandError,
  createInMemoryQualityObligationRepo,
  createQualityObligationCreateDraftHandler,
  type CreateDraftHandler,
  type InMemoryQualityObligationRepo,
} from './rule.qualityObligation.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_REVISION_ID = '22222222-2222-4222-8222-222222222222';
const ENGINE_MANIFEST_REVISION_ID = '33333333-3333-4333-8333-333333333333';
const SCHEMA_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const OPERATION_TYPE_ID = '55555555-5555-4555-8555-555555555555';
const SOURCE_DOC_REVISION_ID = '66666666-6666-4666-8666-666666666666';

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected plain object');
  }
  return value as Record<string, unknown>;
}

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-quality-policy.3',
    idempotencyKey: 'idem-quality-obligation-0001',
    businessDate: '2024-05-01',
    reason: '监管要求新增质量义务',
    payload: {
      definition: { id: DEFINITION_ID, expectedVersion: '7' },
      profileRevisionId: PROFILE_REVISION_ID,
      engineManifestRevisionId: ENGINE_MANIFEST_REVISION_ID,
      ruleKind: 'quality_obligation',
      parameters: {
        algorithm: 'mes.quality.obligation-union.1',
        mergeMode: 'union_all_applicable_bindings',
        conflictMode: 'deny',
        missingEvidenceMode: 'incomplete',
        entries: [
          {
            dutyKey: 'duty.incoming-inspection.001',
            authorityKind: 'regulatory',
            sourceDocumentRevisionIds: [SOURCE_DOC_REVISION_ID],
            requiredInspectionScope: {
              kind: 'explicit_operation_types',
              operationTypeIds: [OPERATION_TYPE_ID],
            },
            waivability: 'nonwaivable',
            purposes: ['incoming_inspection'],
          },
        ],
      },
    },
  };
}

function setup(initialVersion = '7'): {
  repo: InMemoryQualityObligationRepo;
  handler: CreateDraftHandler;
} {
  const repo = createInMemoryQualityObligationRepo();
  repo.seedDefinition({ id: DEFINITION_ID, version: initialVersion });
  const handler = createQualityObligationCreateDraftHandler({ repo, schemaRevisionId: SCHEMA_REVISION_ID });
  return { repo, handler };
}

describe('rule.qualityObligation.createDraft', () => {
  it('正常路径：创建质量义务草稿并返回完整 receipt/result', async () => {
    const { repo, handler } = setup('7');

    const response = await handler(validRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.resultKind).toBe('quality_policy_draft');
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.receipt.idempotencyKey).toBe('idem-quality-obligation-0001');

    expect(response.result.ruleKind).toBe('quality_obligation');
    expect(response.result.version).toBe('8');
    expect(response.result.schemaRevisionId).toBe(SCHEMA_REVISION_ID);
    expect(response.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.result.draftId).toMatch(/^[0-9a-f-]{36}$/i);

    const affected = response.receipt.affectedObjects[0];
    expect(affected.objectType).toBe('domain_draft');
    expect(affected.objectId).toBe(response.result.draftId);
    expect(affected.committedVersion).toBe('8');

    expect(repo.drafts()).toHaveLength(1);
    expect(repo.getDraft(response.result.draftId)?.reason).toBe('监管要求新增质量义务');
    expect((await repo.getDefinition(DEFINITION_ID))?.version).toBe('8');
  });

  it('参数非法：schemaVersion 不匹配时返回 UNSUPPORTED_SCHEMA_VERSION 且不改状态', async () => {
    const { repo, handler } = setup('7');
    const request = validRequest();
    request.schemaVersion = 'u21-quality-policy.2';

    await expect(handler(request)).rejects.toMatchObject({ code: 'UNSUPPORTED_SCHEMA_VERSION' });
    expect(repo.drafts()).toHaveLength(0);
    expect((await repo.getDefinition(DEFINITION_ID))?.version).toBe('7');
  });

  it('参数非法：entries 为空数组时返回 INVALID_ARGUMENT', async () => {
    const { repo, handler } = setup('7');
    const request = validRequest();
    record(record(request.payload).parameters).entries = [];

    await expect(handler(request)).rejects.toBeInstanceOf(RuleCommandError);
    await expect(handler(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(repo.drafts()).toHaveLength(0);
  });

  it('参数非法：expectedVersion 非正 BIGINT 十进制字符串时返回 INVALID_ARGUMENT', async () => {
    const { repo, handler } = setup('7');
    const request = validRequest();
    record(record(request.payload).definition).expectedVersion = '0';

    await expect(handler(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(repo.drafts()).toHaveLength(0);
  });

  it('重复提交：同一 idempotencyKey 相同请求幂等重放，只落一份草稿', async () => {
    const { repo, handler } = setup('7');

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftRevisionId).toBe(first.result.draftRevisionId);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);

    expect(repo.drafts()).toHaveLength(1);
    expect((await repo.getDefinition(DEFINITION_ID))?.version).toBe('8');
  });

  it('重复提交：同一 idempotencyKey 但请求内容不同返回 IDEMPOTENCY_KEY_REUSED', async () => {
    const { repo, handler } = setup('7');
    await handler(validRequest());

    const conflicting = validRequest();
    conflicting.reason = '另一份完全不同的理由';

    await expect(handler(conflicting)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(repo.drafts()).toHaveLength(1);
    expect((await repo.getDefinition(DEFINITION_ID))?.version).toBe('8');
  });

  it('定义不存在：返回 DEFINITION_NOT_FOUND', async () => {
    const repo = createInMemoryQualityObligationRepo();
    const handler = createQualityObligationCreateDraftHandler({ repo, schemaRevisionId: SCHEMA_REVISION_ID });

    await expect(handler(validRequest())).rejects.toMatchObject({ code: 'DEFINITION_NOT_FOUND' });
    expect(repo.drafts()).toHaveLength(0);
  });

  it('版本冲突：expectedVersion 与当前版本不一致返回 VERSION_CONFLICT', async () => {
    const { repo, handler } = setup('9');

    await expect(handler(validRequest())).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(repo.drafts()).toHaveLength(0);
    expect((await repo.getDefinition(DEFINITION_ID))?.version).toBe('9');
  });
});
