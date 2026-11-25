import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  DRAFT_OBJECT_TYPE,
  InMemoryTeamMasterDataRepository,
  MasterCommandError,
  TEAM_OBJECT_TYPE,
  createMasterTeamCreateDraftHandler,
} from './master.team.createDraft.handler.js';
import type {
  AuthContext,
  Clock,
  IdGenerator,
  InMemoryMasterSeed,
  MasterErrorCode,
  MasterTeamCreateDraftHandler,
  MasterTeamCreateDraftRequest,
  MasterTeamCreateDraftResponse,
} from './master.team.createDraft.handler.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL_ID = '99999999-9999-4999-8999-999999999999';
const SITE_ID = '22222222-2222-4222-8222-222222222222';
const DEPARTMENT_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const EVIDENCE_REVISION_ID = '55555555-5555-4555-8555-555555555555';
const TEAM_OBJECT_ID = '66666666-6666-4666-8666-666666666666';
const UNKNOWN_ID = '77777777-7777-4777-8777-777777777777';
const FIXED_NOW = new Date('2025-03-04T05:06:07.000Z');

const clock: Clock = { now: () => FIXED_NOW };

function createIdGenerator(): IdGenerator {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
    },
  };
}

interface RequestOptions {
  idempotencyKey?: string;
  businessDate?: string;
  reason?: string;
  code?: string;
  name?: string;
  policyRevisionId?: string;
  sourceEvidenceRevisionIds?: string[];
  approvalRef?: string;
  target?: { id: string; expectedVersion: number };
}

function buildRequest(options: RequestOptions = {}): MasterTeamCreateDraftRequest {
  const request: MasterTeamCreateDraftRequest = {
    schemaVersion: 'u21-core.1',
    idempotencyKey: options.idempotencyKey ?? 'cmd-1',
    businessDate: options.businessDate ?? '2025-03-04',
    reason: options.reason ?? '新设冲压班组主数据',
    payload: {
      fields: {
        siteId: { id: SITE_ID, expectedVersion: 1 },
        departmentId: { id: DEPARTMENT_ID, expectedVersion: 1 },
        code: options.code ?? 'TEAM-A',
        name: options.name ?? '冲压一班',
      },
      sourceEvidenceRevisionIds: options.sourceEvidenceRevisionIds ?? [EVIDENCE_REVISION_ID],
      policyRevisionId: options.policyRevisionId ?? POLICY_REVISION_ID,
    },
  };
  if (options.target !== undefined) {
    request.payload.target = options.target;
  }
  if (options.approvalRef !== undefined) {
    request.approvalRef = options.approvalRef;
  }
  return request;
}

interface Harness {
  repo: InMemoryTeamMasterDataRepository;
  ctx: AuthContext;
  handler: MasterTeamCreateDraftHandler;
  call(input: unknown): Promise<MasterTeamCreateDraftResponse>;
  callWith(ctx: AuthContext, input: unknown): Promise<MasterTeamCreateDraftResponse>;
}

function createHarness(options: { teamVersion?: number } = {}): Harness {
  const seed: InMemoryMasterSeed = {
    policyRevisions: [{ tenantId: TENANT_ID, policyRevisionId: POLICY_REVISION_ID }],
    evidenceRevisions: [{ tenantId: TENANT_ID, revisionId: EVIDENCE_REVISION_ID }],
    dependencySnapshots: [],
    teams:
      options.teamVersion === undefined
        ? []
        : [{ tenantId: TENANT_ID, objectId: TEAM_OBJECT_ID, code: 'TEAM-LEGACY', version: options.teamVersion }],
  };
  const repo = new InMemoryTeamMasterDataRepository(seed);
  const handler = createMasterTeamCreateDraftHandler({ repo, clock, ids: createIdGenerator() });
  const ctx: AuthContext = { tenantId: TENANT_ID, principalId: PRINCIPAL_ID };
  return {
    repo,
    ctx,
    handler,
    call: (input: unknown) => handler(ctx, input),
    callWith: (callCtx: AuthContext, input: unknown) => handler(callCtx, input),
  };
}

async function expectMasterError(
  promise: Promise<unknown>,
  code: MasterErrorCode,
): Promise<MasterCommandError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MasterCommandError);
    const masterError = error as MasterCommandError;
    expect(masterError.code).toBe(code);
    return masterError;
  }
  throw new Error(`expected MasterCommandError with code ${code}`);
}

describe('master.team.createDraft', () => {
  it('创建草稿：正常路径返回 completed 回执与草稿标识', async () => {
    const harness = createHarness();
    const response = await harness.call(buildRequest({ approvalRef: '88888888-8888-4888-8888-888888888888' }));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('cmd-1');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-03-04T05:06:07.000Z');
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: DRAFT_OBJECT_TYPE, objectId: response.result.draftId, version: 1 },
    ]);
    expect(response.result.changeKind).toBe('create');
    expect(response.result.draftVersion).toBe(1);

    const draft = harness.repo.findDraft(response.result.draftId);
    expect(draft?.code).toBe('TEAM-A');
    expect(draft?.name).toBe('冲压一班');
    expect(draft?.approvalRef).toBe('88888888-8888-4888-8888-888888888888');
    expect(draft?.sourceEvidenceRevisionIds).toEqual([EVIDENCE_REVISION_ID]);
  });

  it('amend 草稿：目标版本自增并出现在 affectedObjects', async () => {
    const harness = createHarness({ teamVersion: 3 });
    const response = await harness.call(buildRequest({ target: { id: TEAM_OBJECT_ID, expectedVersion: 3 } }));

    expect(response.result.changeKind).toBe('amend');
    expect(response.result.draftVersion).toBe(4);
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: DRAFT_OBJECT_TYPE, objectId: response.result.draftId, version: 4 },
      { objectType: TEAM_OBJECT_TYPE, objectId: TEAM_OBJECT_ID, version: 4 },
    ]);
    expect(await harness.repo.getTeamVersion(TENANT_ID, TEAM_OBJECT_ID)).toBe(4);
  });

  it('参数非法：schemaVersion/日期/证据数组/未知属性/非对象 → INVALID_ARGUMENT', async () => {
    const harness = createHarness();

    await expectMasterError(harness.call({ ...buildRequest(), schemaVersion: 'u21-core.2' }), 'INVALID_ARGUMENT');
    await expectMasterError(harness.call(buildRequest({ businessDate: '2025-02-30' })), 'INVALID_ARGUMENT');
    await expectMasterError(harness.call(buildRequest({ idempotencyKey: '' })), 'INVALID_ARGUMENT');
    await expectMasterError(harness.call(buildRequest({ sourceEvidenceRevisionIds: [] })), 'INVALID_ARGUMENT');
    await expectMasterError(harness.call(buildRequest({ sourceEvidenceRevisionIds: ['not-a-uuid'] })), 'INVALID_ARGUMENT');
    await expectMasterError(harness.call({ ...buildRequest(), extra: true }), 'INVALID_ARGUMENT');
    await expectMasterError(harness.call(null), 'INVALID_ARGUMENT');
  });

  it('重复提交：同键同载荷返回同一回执并标记 replayed', async () => {
    const harness = createHarness();
    const first = await harness.call(buildRequest());
    const second = await harness.call(buildRequest());
    const third = await harness.call(buildRequest());

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(third.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result).toEqual(first.result);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);
  });

  it('重复提交：同键不同载荷 → IDEMPOTENCY_CONFLICT', async () => {
    const harness = createHarness();
    await harness.call(buildRequest());
    await expectMasterError(harness.call(buildRequest({ code: 'TEAM-B' })), 'IDEMPOTENCY_CONFLICT');
  });

  it('引用校验：策略修订不存在 / 证据不可访问 / 快照不存在', async () => {
    const harness = createHarness();

    await expectMasterError(
      harness.call(buildRequest({ policyRevisionId: UNKNOWN_ID })),
      'POLICY_REVISION_NOT_FOUND',
    );
    await expectMasterError(
      harness.call(buildRequest({ sourceEvidenceRevisionIds: [UNKNOWN_ID] })),
      'EVIDENCE_REVISION_NOT_ACCESSIBLE',
    );
    await expectMasterError(
      harness.call({ ...buildRequest(), dependencySnapshotId: UNKNOWN_ID }),
      'DEPENDENCY_SNAPSHOT_NOT_FOUND',
    );
  });

  it('版本守卫：目标不存在 → TARGET_NOT_FOUND；版本漂移 → VERSION_CONFLICT；编码重复 → TEAM_CODE_CONFLICT', async () => {
    const harness = createHarness({ teamVersion: 5 });

    await expectMasterError(
      harness.call(buildRequest({ target: { id: UNKNOWN_ID, expectedVersion: 1 } })),
      'TARGET_NOT_FOUND',
    );
    await expectMasterError(
      harness.call(buildRequest({ target: { id: TEAM_OBJECT_ID, expectedVersion: 4 } })),
      'VERSION_CONFLICT',
    );
    await expectMasterError(harness.call(buildRequest({ code: 'TEAM-LEGACY' })), 'TEAM_CODE_CONFLICT');
  });

  it('未认证：缺少租户上下文 → UNAUTHENTICATED', async () => {
    const harness = createHarness();
    await expectMasterError(
      harness.callWith({ tenantId: '', principalId: PRINCIPAL_ID }, buildRequest()),
      'UNAUTHENTICATED',
    );
  });
});
