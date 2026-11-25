import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  SCHEMA_VERSION,
  completeMaintenance,
  createInMemoryRepo,
  type CompleteMaintenanceDeps,
  type CompleteMaintenanceRequest,
  type MoldAggregateState,
} from './mold.completeMaintenance.handler.js';

const MOLD_ID = randomUUID();
const MAINTENANCE_REQUEST_ID = randomUUID();
const MAINTENANCE_ID = randomUUID();
const EXECUTION_ID = randomUUID();
const RECEIPT_ID = randomUUID();
const SUBJECT_ID = randomUUID();
const APPROVAL_REF = randomUUID();
const AUTHORIZATION_POLICY_REVISION_ID = randomUUID();
const DEPENDENCY_SNAPSHOT_ID = randomUUID();
const APPROVAL_SCHEMA_REVISION_ID = randomUUID();
const APPROVAL_DOCUMENT_REVISION_ID = randomUUID();
const CAPTURE_SCHEMA_REVISION_ID = randomUUID();
const CAPTURE_DOCUMENT_REVISION_ID = randomUUID();
const MAINTENANCE_POLICY_REVISION_ID = randomUUID();
const CURRENT_EVENT_ID = randomUUID();
const APPROVAL_BINDING_ID = randomUUID();

const APPROVAL_DIGEST = 'f'.repeat(64);
const SOURCE_SET_DIGEST = 'a'.repeat(64);

const FIXED_NOW = new Date('2025-03-04T05:06:07.890Z');
const COMPLETED_AT = '2025-03-04T05:06:07.890000Z';
const EXECUTION_STARTED_AT = '2025-03-02T01:00:00Z';
const ACTUAL_FINISHED_AT = '2025-03-03T09:00:00Z';
const DEFAULT_IDEMPOTENCY_KEY = 'idem-mold-complete-maintenance-0001';

function buildState(overrides: Partial<MoldAggregateState> = {}): MoldAggregateState {
  return {
    moldId: MOLD_ID,
    moldVersion: '7',
    requestId: MAINTENANCE_REQUEST_ID,
    requestVersion: '3',
    maintenanceId: MAINTENANCE_ID,
    maintenanceVersion: '2',
    maintenanceKind: 'repair',
    plannedStartAt: '2025-03-01T00:00:00Z',
    plannedFinishAt: '2025-03-02T00:00:00Z',
    requestDocument: {
      schemaRevisionId: APPROVAL_SCHEMA_REVISION_ID,
      documentRevisionId: APPROVAL_DOCUMENT_REVISION_ID,
      digest: APPROVAL_DIGEST,
    },
    currentApprovalBindingId: APPROVAL_BINDING_ID,
    executionId: EXECUTION_ID,
    executionVersion: '4',
    executionStartedAt: EXECUTION_STARTED_AT,
    ...overrides,
  };
}

function buildRequest(overrides: Partial<CompleteMaintenanceRequest> = {}): CompleteMaintenanceRequest {
  const base: CompleteMaintenanceRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: DEFAULT_IDEMPOTENCY_KEY,
    businessDate: '2025-03-04',
    reason: '修复型腔拉伤并复检合格',
    subjectId: SUBJECT_ID,
    approvalRef: APPROVAL_REF,
    authorizationPolicyRevisionId: AUTHORIZATION_POLICY_REVISION_ID,
    approvalDecisionEvidence: {
      schemaRevisionId: APPROVAL_SCHEMA_REVISION_ID,
      documentRevisionId: APPROVAL_DOCUMENT_REVISION_ID,
      digest: APPROVAL_DIGEST,
    },
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      mold: { id: MOLD_ID, expectedVersion: '7' },
      request: { id: MAINTENANCE_REQUEST_ID, expectedVersion: '3' },
      maintenance: { id: MAINTENANCE_ID, expectedVersion: '2' },
      maintenancePolicyRevisionId: MAINTENANCE_POLICY_REVISION_ID,
      sourceCapture: {
        schemaRevisionId: CAPTURE_SCHEMA_REVISION_ID,
        documentRevisionId: CAPTURE_DOCUMENT_REVISION_ID,
        digest: APPROVAL_DIGEST,
      },
      sourceSetDigest: SOURCE_SET_DIGEST,
      sourceEvent: { namespace: 'mold.maintenance', key: 'maint-2025-03-03-0001' },
      expectedCurrentEventId: CURRENT_EVENT_ID,
      actualFinishedAt: ACTUAL_FINISHED_AT,
    },
  };
  return { ...base, ...overrides };
}

function buildDeps(repo: ReturnType<typeof createInMemoryRepo>): CompleteMaintenanceDeps {
  return { repo, now: () => FIXED_NOW, newId: () => RECEIPT_ID };
}

describe('mold.completeMaintenance handler', () => {
  it('正常路径：完成维保请求，返回回执与推进后的版本', async () => {
    const repo = createInMemoryRepo([buildState()]);
    const result = await completeMaintenance(buildRequest(), buildDeps(repo));

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.schemaVersion).toBe(SCHEMA_VERSION);
    expect(result.value.status).toBe('completed');
    expect(result.value.receipt).toEqual({
      receiptId: RECEIPT_ID,
      commandCode: COMMAND_CODE,
      idempotencyKey: DEFAULT_IDEMPOTENCY_KEY,
      requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      completedAt: COMPLETED_AT,
      replayed: false,
    });

    expect(result.value.result.kind).toBe('maintenance_completed');
    expect(result.value.result.request).toMatchObject({
      id: MAINTENANCE_REQUEST_ID,
      version: '4',
      moldId: MOLD_ID,
      requestState: 'completed',
      maintenanceKind: 'repair',
      plannedStartAt: '2025-03-01T00:00:00Z',
      plannedFinishAt: '2025-03-02T00:00:00Z',
      currentApprovalBindingId: APPROVAL_BINDING_ID,
    });
    expect(result.value.result.execution).toMatchObject({
      id: EXECUTION_ID,
      version: '5',
      requestId: MAINTENANCE_REQUEST_ID,
      moldId: MOLD_ID,
      status: 'completed',
      startedAt: EXECUTION_STARTED_AT,
      finishedAt: ACTUAL_FINISHED_AT,
    });

    const stored = await repo.loadMold(MOLD_ID);
    expect(stored?.moldVersion).toBe('8');
    expect(stored?.requestVersion).toBe('4');
    expect(stored?.maintenanceVersion).toBe('3');
    expect(stored?.executionVersion).toBe('5');
  });

  it('参数非法：缺失/格式错误的字段返回 VALIDATION_FAILED 且不写库', async () => {
    const repo = createInMemoryRepo([buildState()]);
    const invalidBody = {
      ...buildRequest(),
      idempotencyKey: '',
      businessDate: '2025-02-30',
      subjectId: 'not-a-uuid',
      payload: {
        ...buildRequest().payload,
        mold: { id: 'not-a-uuid', expectedVersion: '0' },
      },
    };

    const result = await completeMaintenance(invalidBody, buildDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('VALIDATION_FAILED');
    const issues = result.error.details?.['issues'];
    expect(Array.isArray(issues)).toBe(true);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '$.idempotencyKey' }),
        expect.objectContaining({ path: '$.businessDate' }),
        expect.objectContaining({ path: '$.subjectId' }),
        expect.objectContaining({ path: '$.payload.mold.id' }),
        expect.objectContaining({ path: '$.payload.mold.expectedVersion' }),
      ]),
    );

    expect(await repo.findReceipt(DEFAULT_IDEMPOTENCY_KEY)).toBeNull();
    const stored = await repo.loadMold(MOLD_ID);
    expect(stored?.moldVersion).toBe('7');
    expect(stored?.executionVersion).toBe('4');
  });

  it('参数非法：请求体不是对象时返回 VALIDATION_FAILED', async () => {
    const repo = createInMemoryRepo([buildState()]);
    const result = await completeMaintenance(null, buildDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('VALIDATION_FAILED');
    expect(result.error.details?.['issues']).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '$' })]),
    );
  });

  it('重复提交（幂等）：同 key 同内容返回同一回执且只推进一次版本', async () => {
    const repo = createInMemoryRepo([buildState()]);
    const deps = buildDeps(repo);

    const first = await completeMaintenance(buildRequest(), deps);
    const second = await completeMaintenance(buildRequest(), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.value).toEqual(first.value);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.requestDigest).toBe(first.value.receipt.requestDigest);
    expect(second.value.receipt.replayed).toBe(false);

    const stored = await repo.loadMold(MOLD_ID);
    expect(stored?.moldVersion).toBe('8');
    expect(stored?.executionVersion).toBe('5');
  });

  it('重复提交（幂等）：同 key 不同内容返回 IDEMPOTENCY_KEY_REUSED', async () => {
    const repo = createInMemoryRepo([buildState()]);
    const deps = buildDeps(repo);

    const first = await completeMaintenance(buildRequest(), deps);
    expect(first.ok).toBe(true);

    const conflicting = await completeMaintenance(
      buildRequest({ reason: '换了另一段完全不同的完成理由' }),
      deps,
    );

    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(conflicting.error.details?.['idempotencyKey']).toBe(DEFAULT_IDEMPOTENCY_KEY);

    const stored = await repo.loadMold(MOLD_ID);
    expect(stored?.moldVersion).toBe('8');
  });

  it('版本冲突：expectedVersion 与聚合不一致返回 VERSION_CONFLICT', async () => {
    const repo = createInMemoryRepo([buildState({ moldVersion: '9' })]);
    const result = await completeMaintenance(buildRequest(), buildDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('VERSION_CONFLICT');
    expect(result.error.details?.['conflicts']).toEqual([
      expect.objectContaining({
        path: '$.payload.mold.expectedVersion',
        expectedVersion: '7',
        actualVersion: '9',
      }),
    ]);

    const stored = await repo.loadMold(MOLD_ID);
    expect(stored?.moldVersion).toBe('9');
    expect(await repo.findReceipt(DEFAULT_IDEMPOTENCY_KEY)).toBeNull();
  });

  it('实体不存在：模具无绑定维保请求时返回 MOLD_NOT_FOUND', async () => {
    const repo = createInMemoryRepo([]);
    const result = await completeMaintenance(buildRequest(), buildDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MOLD_NOT_FOUND');
    expect(result.error.details?.['moldId']).toBe(MOLD_ID);
  });
});
