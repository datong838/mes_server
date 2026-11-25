import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryDepartmentDraftRepository,
  createDepartmentCreateDraftHandler,
  type CreateDraftHandler,
  type CreateDraftRequest,
  type MasterDataPorts,
} from './master.department.createDraft.handler.js';

function makeRequest(): CreateDraftRequest {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: randomUUID(),
    businessDate: '2024-05-06',
    reason: '新增装配部门草稿，走主数据变更审批',
    approvalRef: randomUUID(),
    dependencySnapshotId: randomUUID(),
    payload: {
      fields: {
        siteId: { id: randomUUID(), expectedVersion: 3 },
        parentId: { id: randomUUID(), expectedVersion: 2 },
        code: 'DEPT-ASSY-01',
        name: '装配部',
      },
      sourceEvidenceRevisionIds: [randomUUID()],
      policyRevisionId: randomUUID(),
    },
  };
}

function makePorts(overrides: Partial<MasterDataPorts> = {}): MasterDataPorts {
  const base: MasterDataPorts = {
    policyRevisionExists: async () => true,
    resolveReference: async (_objectType, ref) => ({ currentVersion: ref.expectedVersion }),
    findUnavailableEvidence: async () => [],
  };
  return { ...base, ...overrides };
}

interface Harness {
  repo: InMemoryDepartmentDraftRepository;
  handler: CreateDraftHandler;
}

function makeHarness(overrides: Partial<MasterDataPorts> = {}): Harness {
  const repo = new InMemoryDepartmentDraftRepository();
  const handler = createDepartmentCreateDraftHandler({ repo, ports: makePorts(overrides) });
  return { repo, handler };
}

describe('master.department.createDraft handler', () => {
  it('正常路径：创建草稿成功并落库', async () => {
    const { repo, handler } = makeHarness();
    const request = makeRequest();

    const outcome = await handler(request);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.status).toBe(200);
    expect(outcome.body.status).toBe('completed');
    expect(outcome.body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(outcome.body.receipt.idempotencyKey).toBe(request.idempotencyKey);
    expect(outcome.body.receipt.resultKind).toBe('draft');
    expect(outcome.body.receipt.replayed).toBe(false);
    expect(outcome.body.receipt.affectedObjects).toHaveLength(1);
    expect(outcome.body.result.changeKind).toBe('create');
    expect(outcome.body.result.draftVersion).toBe(1);

    const stored = await repo.getDraft(outcome.body.result.draftId);
    expect(stored).not.toBeNull();
    expect(stored?.code).toBe('DEPT-ASSY-01');
    expect(stored?.siteId).toBe(request.payload.fields.siteId.id);
    expect(stored?.parentId).toBe(request.payload.fields.parentId?.id ?? null);
    expect(repo.draftCount).toBe(1);
  });

  it('正常路径：携带 target 时为 amend 且受影响对象版本递增', async () => {
    const { handler } = makeHarness();
    const base = makeRequest();
    const target = { id: randomUUID(), expectedVersion: 5 };
    const request: CreateDraftRequest = { ...base, payload: { ...base.payload, target } };

    const outcome = await handler(request);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.body.result.changeKind).toBe('amend');
    expect(outcome.body.receipt.affectedObjects[0]).toEqual({
      objectType: 'master.department',
      objectId: target.id,
      version: 6,
    });
  });

  it('参数非法：返回 400 INVALID_REQUEST 且列出全部问题', async () => {
    const { repo, handler } = makeHarness();

    const outcome = await handler({
      schemaVersion: 'u21-core.0',
      idempotencyKey: '',
      businessDate: '2024-13-40',
      reason: '',
      unexpected: true,
      payload: {
        fields: {
          siteId: { id: 'not-a-uuid', expectedVersion: 0 },
          code: '',
          name: '',
        },
        sourceEvidenceRevisionIds: [],
        policyRevisionId: 'nope',
      },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(400);
    expect(outcome.body.error.code).toBe('INVALID_REQUEST');

    const details = outcome.body.error.details as { issues: Array<{ path: string; message: string }> };
    expect(Array.isArray(details.issues)).toBe(true);
    expect(details.issues.length).toBeGreaterThanOrEqual(8);
    const paths = details.issues.map((issue) => issue.path);
    expect(paths).toContain('$.schemaVersion');
    expect(paths).toContain('$.idempotencyKey');
    expect(paths).toContain('$.businessDate');
    expect(paths).toContain('$.unexpected');
    expect(paths).toContain('$.payload.fields.siteId.id');
    expect(paths).toContain('$.payload.sourceEvidenceRevisionIds');
    expect(await repo.findReceipt('')).toBeNull();
    expect(repo.draftCount).toBe(0);
  });

  it('参数非法：请求体不是对象时返回 400', async () => {
    const { handler } = makeHarness();
    const outcome = await handler(null);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(400);
    expect(outcome.body.error.code).toBe('INVALID_REQUEST');
  });

  it('重复提交（幂等）：相同幂等键与相同内容返回 replayed 回执', async () => {
    const { repo, handler } = makeHarness();
    const request = makeRequest();

    const first = await handler(request);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler({ ...request });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.result.draftId).toBe(first.body.result.draftId);
    expect(repo.draftCount).toBe(1);
  });

  it('重复提交（幂等冲突）：相同幂等键但内容不同返回 409', async () => {
    const { handler } = makeHarness();
    const request = makeRequest();

    const first = await handler(request);
    expect(first.ok).toBe(true);

    const conflicting: CreateDraftRequest = {
      ...request,
      reason: '变更后的原因文本',
      payload: {
        ...request.payload,
        fields: { ...request.payload.fields, name: '装配部（改名）' },
      },
    };
    const second = await handler(conflicting);

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('引用版本过期：返回 409 REFERENCE_STALE', async () => {
    const staleSiteId = randomUUID();
    const base = makeRequest();
    const request: CreateDraftRequest = {
      ...base,
      payload: {
        ...base.payload,
        fields: { ...base.payload.fields, siteId: { id: staleSiteId, expectedVersion: 3 } },
      },
    };
    const { handler } = makeHarness({
      resolveReference: async (_objectType, ref) =>
        ref.id === staleSiteId ? { currentVersion: 4 } : { currentVersion: ref.expectedVersion },
    });

    const outcome = await handler(request);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(409);
    expect(outcome.body.error.code).toBe('REFERENCE_STALE');
    expect(outcome.body.error.details).toMatchObject({
      path: 'payload.fields.siteId',
      expectedVersion: 3,
      currentVersion: 4,
    });
  });

  it('证据不可访问：返回 422 EVIDENCE_NOT_ACCESSIBLE', async () => {
    const missing = randomUUID();
    const { handler } = makeHarness({
      findUnavailableEvidence: async (ids) => ids.filter((id) => id === missing),
    });
    const base = makeRequest();
    const request: CreateDraftRequest = {
      ...base,
      payload: { ...base.payload, sourceEvidenceRevisionIds: [missing] },
    };

    const outcome = await handler(request);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(422);
    expect(outcome.body.error.code).toBe('EVIDENCE_NOT_ACCESSIBLE');
    expect(outcome.body.error.details).toMatchObject({ missingEvidenceRevisionIds: [missing] });
  });
});
