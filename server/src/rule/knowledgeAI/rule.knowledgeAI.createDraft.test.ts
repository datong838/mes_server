import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  COMPLETED_AT_PATTERN,
  SCHEMA_VERSION,
  createDraftKnowledgeAIRule,
  createInMemoryRepo,
} from './rule.knowledgeAI.createDraft.handler.js';

const RULE_ID = randomUUID();
const PROFILE_ID = randomUUID();
const MANIFEST_ID = randomUUID();
const REVIEW_ID = randomUUID();
const POLICY_ID = randomUUID();
const MODEL_ID = randomUUID();

interface MutableRequest {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: string;
    definition: { id: string; expectedVersion: string };
    profileAdoptionId: string;
    engineManifestRevisionId: string;
    parameters: Record<string, unknown>;
  };
}

function makeRequest(mutate?: (request: MutableRequest) => void): MutableRequest {
  const request: MutableRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: randomUUID(),
    businessDate: '2025-01-15',
    reason: 'author knowledge AI rule draft',
    payload: {
      parameterFamily: 'knowledgeAI',
      definition: { id: RULE_ID, expectedVersion: '1' },
      profileAdoptionId: PROFILE_ID,
      engineManifestRevisionId: MANIFEST_ID,
      parameters: {
        sourceReviewRevision: { id: REVIEW_ID, expectedVersion: 3 },
        accessPolicyRevision: { id: POLICY_ID, expectedVersion: 1 },
        modelPolicyRevision: { id: MODEL_ID, expectedVersion: 2 },
        maxInputTokens: 8000,
        maxOutputTokens: 2000,
        maximumToolSteps: 4,
        toolAllowlist: ['scan_document', 'read_device'],
      },
    },
  };
  mutate?.(request);
  return request;
}

describe('rule.knowledgeAI.createDraft', () => {
  it('正常路径：创建草稿并返回两条受影响对象与推进后的规则版本', async () => {
    const repo = createInMemoryRepo();
    const response = await createDraftKnowledgeAIRule(makeRequest(), {
      repo,
      now: () => new Date('2025-01-15T08:09:10.123Z'),
      newId: () => randomUUID(),
    });

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-01-15T08:09:10.123000Z');
    expect(COMPLETED_AT_PATTERN.test(response.receipt.completedAt)).toBe(true);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    const types = response.receipt.affectedObjects.map((object) => object.objectType).sort();
    expect(types).toEqual(['business_rule_revision', 'rule_revision_control']);
    for (const object of response.receipt.affectedObjects) {
      expect(object.revisionRef.kind).toBe('cas');
      expect(Number(object.revisionRef.committedVersion)).toBeGreaterThan(0);
    }

    expect(response.result.ruleRevisionId).toBe(RULE_ID);
    expect(response.result.ruleVersion).toBe('2');
    expect(repo.getRevisionVersion(RULE_ID)).toBe(2n);
    expect(repo.getControlVersion(RULE_ID)).toBe(1n);
  });

  it('参数非法：schemaVersion、日期、未知字段、reason 均被拒绝', async () => {
    const repo = createInMemoryRepo();
    const cases: Array<{ name: string; request: MutableRequest }> = [
      {
        name: 'schemaVersion mismatch',
        request: makeRequest((request) => {
          request.schemaVersion = 'u21-native-rule-authoring.1';
        }),
      },
      {
        name: 'invalid businessDate',
        request: makeRequest((request) => {
          request.businessDate = '2025-02-30';
        }),
      },
      {
        name: 'unknown payload property',
        request: makeRequest((request) => {
          request.payload.parameters.unexpectedBudget = 10;
          (request.payload as Record<string, unknown>).unexpected = true;
        }),
      },
      {
        name: 'empty reason',
        request: makeRequest((request) => {
          request.reason = '';
        }),
      },
      {
        name: 'invalid tool name',
        request: makeRequest((request) => {
          request.payload.parameters.toolAllowlist = ['format_disk'];
        }),
      },
      {
        name: 'non bigint expectedVersion',
        request: makeRequest((request) => {
          request.payload.definition.expectedVersion = '007';
        }),
      },
    ];

    for (const testCase of cases) {
      await expect(
        createDraftKnowledgeAIRule(testCase.request, { repo }),
        testCase.name,
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(repo.getRevisionVersion(RULE_ID)).toBeUndefined();
  });

  it('重复提交（幂等）：相同幂等键回放原回执且不再次推进版本', async () => {
    const repo = createInMemoryRepo();
    const request = makeRequest();

    const first = await createDraftKnowledgeAIRule(request, { repo });
    const second = await createDraftKnowledgeAIRule(request, { repo });

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
    expect(repo.getRevisionVersion(RULE_ID)).toBe(2n);
    expect(repo.getControlVersion(RULE_ID)).toBe(1n);
  });

  it('同一幂等键不同请求体：返回 IDEMPOTENCY_KEY_REUSED', async () => {
    const repo = createInMemoryRepo();
    const idempotencyKey = randomUUID();

    await createDraftKnowledgeAIRule(
      makeRequest((request) => {
        request.idempotencyKey = idempotencyKey;
      }),
      { repo },
    );

    await expect(
      createDraftKnowledgeAIRule(
        makeRequest((request) => {
          request.idempotencyKey = idempotencyKey;
          request.reason = 'a totally different reason';
        }),
        { repo },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('CAS 版本冲突：旧 expectedVersion 再次提交返回 VERSION_CONFLICT，新版本可继续推进', async () => {
    const repo = createInMemoryRepo();

    const created = await createDraftKnowledgeAIRule(
      makeRequest((request) => {
        request.payload.definition.expectedVersion = '1';
      }),
      { repo },
    );
    expect(created.result.ruleVersion).toBe('2');

    await expect(
      createDraftKnowledgeAIRule(
        makeRequest((request) => {
          request.payload.definition.expectedVersion = '1';
        }),
        { repo },
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    const advanced = await createDraftKnowledgeAIRule(
      makeRequest((request) => {
        request.payload.definition.expectedVersion = '2';
      }),
      { repo },
    );
    expect(advanced.result.ruleVersion).toBe('3');
    expect(repo.getRevisionVersion(RULE_ID)).toBe(3n);
    expect(repo.getControlVersion(RULE_ID)).toBe(2n);
  });
});
