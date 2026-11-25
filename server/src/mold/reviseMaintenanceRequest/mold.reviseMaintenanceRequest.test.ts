import { beforeEach, describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  SCHEMA_VERSION,
  defaultMoldStore,
  resetMoldStore,
  reviseMaintenanceRequest,
  seedMoldStore,
  type ReviseMaintenanceRequestInput,
  type ReviseMaintenanceRequestPayload,
  type ReviseMaintenanceResponse,
} from './mold.reviseMaintenanceRequest.handler.js';

const MOLD_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const REQUEST_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const OTHER_REQUEST_ID = '3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f';
const SUBJECT_ID = '4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f80';
const POLICY_REVISION_ID = '5e6f7a8b-9c0d-4e1f-8a2b-4c5d6e7f8091';
const APPROVAL_REF = '6f7a8b9c-0d1e-4f2a-9b3c-5d6e7f809102';
const DEPENDENCY_SNAPSHOT_ID = '70819a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b';
const SCHEMA_REVISION_ID = '8192a3b4-5c6d-4e7f-9a8b-9c0d1e2f3a4b';
const DOCUMENT_REVISION_ID = '92a3b4c5-6d7e-4f80-8b9c-0d1e2f3a4b5c';
const KIND_SCHEMA_REVISION_ID = 'a3b4c5d6-7e8f-4a90-9c0d-1e2f3a4b5c6d';
const KIND_DOCUMENT_REVISION_ID = 'b4c5d6e7-8f90-4a01-9d1e-2f3a4b5c6d7e';
const DIGEST = 'c'.repeat(64);

const FIXED_NOW = new Date('2025-03-04T09:15:30.123Z');

function makeRequest(
  overrides: Partial<ReviseMaintenanceRequestInput> = {},
): ReviseMaintenanceRequestInput {
  const base: ReviseMaintenanceRequestInput = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-mold-revise-0001',
    businessDate: '2025-03-04',
    reason: '调整保养请求的保养类型与计划时间',
    subjectId: SUBJECT_ID,
    approvalRef: APPROVAL_REF,
    authorizationPolicyRevisionId: POLICY_REVISION_ID,
    approvalDecisionEvidence: {
      schemaRevisionId: SCHEMA_REVISION_ID,
      documentRevisionId: DOCUMENT_REVISION_ID,
      digest: DIGEST,
    },
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      mold: { id: MOLD_ID, expectedVersion: '7' },
      maintenancePolicyRevisionId: POLICY_REVISION_ID,
      sourceCapture: {
        schemaRevisionId: SCHEMA_REVISION_ID,
        documentRevisionId: DOCUMENT_REVISION_ID,
        digest: DIGEST,
      },
      sourceSetDigest: DIGEST,
      sourceEvent: { namespace: 'mold', key: 'evt-mold-revise-0001' },
      request: { id: REQUEST_ID, expectedVersion: '3' },
      replacementBody: {
        maintenanceKind: 'repair',
        kindDefinition: {
          schemaRevisionId: KIND_SCHEMA_REVISION_ID,
          documentRevisionId: KIND_DOCUMENT_REVISION_ID,
          digest: DIGEST,
        },
        plannedStartAt: '2025-03-05T08:00:00.000Z',
        plannedFinishAt: '2025-03-05T12:00:00.000Z',
      },
    },
  };
  return { ...base, ...overrides };
}

function withPayload(
  request: ReviseMaintenanceRequestInput,
  patch: Partial<ReviseMaintenanceRequestPayload>,
): ReviseMaintenanceRequestInput {
  return { ...request, payload: { ...request.payload, ...patch } };
}

function expectOk(result: Awaited<ReturnType<typeof reviseMaintenanceRequest>>): ReviseMaintenanceResponse {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

describe('mold.reviseMaintenanceRequest', () => {
  beforeEach(() => {
    resetMoldStore();
    seedMoldStore({
      molds: [{ id: MOLD_ID, version: '7', status: 'ready', subjectId: SUBJECT_ID }],
      requests: [
        {
          id: REQUEST_ID,
          version: '3',
          moldId: MOLD_ID,
          subjectId: SUBJECT_ID,
          requestState: 'draft',
          maintenanceKind: 'service',
          plannedStartAt: null,
          plannedFinishAt: null,
          requestDocument: {
            schemaRevisionId: SCHEMA_REVISION_ID,
            documentRevisionId: DOCUMENT_REVISION_ID,
            digest: DIGEST,
          },
          currentApprovalBindingId: null,
        },
      ],
    });
  });

  it('正常路径：修订成功并推进请求/模具版本', async () => {
    const response = expectOk(
      await reviseMaintenanceRequest(makeRequest(), { now: () => FIXED_NOW }),
    );

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-mold-revise-0001');
    expect(response.receipt.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.receipt.completedAt).toBe('2025-03-04T09:15:30.123000Z');
    expect(response.receipt.replayed).toBe(false);

    expect(response.result.kind).toBe('request_revised');
    expect(response.result.execution).toBeNull();
    expect(response.result.request.id).toBe(REQUEST_ID);
    expect(response.result.request.version).toBe('4');
    expect(response.result.request.requestState).toBe('draft');
    expect(response.result.request.maintenanceKind).toBe('repair');
    expect(response.result.request.plannedStartAt).toBe('2025-03-05T08:00:00.000Z');
    expect(response.result.request.plannedFinishAt).toBe('2025-03-05T12:00:00.000Z');
    expect(response.result.request.currentApprovalBindingId).toBe(APPROVAL_REF);
    expect(response.result.mold.version).toBe('8');
    expect(response.result.mold.technicalEligibility).toBe('unchanged');

    expect(defaultMoldStore.requests.get(REQUEST_ID)?.version).toBe('4');
    expect(defaultMoldStore.requests.get(REQUEST_ID)?.maintenanceKind).toBe('repair');
    expect(defaultMoldStore.molds.get(MOLD_ID)?.version).toBe('8');
  });

  it('参数非法：缺失/越界字段返回 VALIDATION_FAILED 与定位信息', async () => {
    const missingReason = makeRequest({ reason: '' });
    const result = await reviseMaintenanceRequest(missingReason, { now: () => FIXED_NOW });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected validation failure');
    }
    expect(result.error.code).toBe('VALIDATION_FAILED');
    expect(result.error.httpStatus).toBe(400);
    const issues = result.error.details.issues as Array<{ path: string; message: string }>;
    expect(Array.isArray(issues)).toBe(true);
    expect(issues.some((issue) => issue.path === '$.reason')).toBe(true);

    const badVersion = await reviseMaintenanceRequest(
      withPayload(makeRequest(), { request: { id: REQUEST_ID, expectedVersion: '0' } }),
      { now: () => FIXED_NOW },
    );
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) {
      throw new Error('expected validation failure');
    }
    expect(badVersion.error.code).toBe('VALIDATION_FAILED');
    const badVersionIssues = badVersion.error.details.issues as Array<{ path: string }>;
    expect(badVersionIssues.some((issue) => issue.path === '$.payload.request.expectedVersion')).toBe(
      true,
    );

    const nonObject = await reviseMaintenanceRequest('not-an-object', { now: () => FIXED_NOW });
    expect(nonObject.ok).toBe(false);
    if (nonObject.ok) {
      throw new Error('expected validation failure');
    }
    expect(nonObject.error.code).toBe('VALIDATION_FAILED');
    expect(defaultMoldStore.requests.get(REQUEST_ID)?.version).toBe('3');
  });

  it('重复提交：同 idempotencyKey 同内容幂等返回同一回执，不同内容冲突', async () => {
    const first = expectOk(await reviseMaintenanceRequest(makeRequest(), { now: () => FIXED_NOW }));
    const second = expectOk(await reviseMaintenanceRequest(makeRequest(), { now: () => FIXED_NOW }));

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.requestDigest).toBe(first.receipt.requestDigest);
    expect(second.result.request.version).toBe(first.result.request.version);
    // 只推进一次
    expect(defaultMoldStore.requests.get(REQUEST_ID)?.version).toBe('4');
    expect(defaultMoldStore.molds.get(MOLD_ID)?.version).toBe('8');

    const conflict = await reviseMaintenanceRequest(
      makeRequest({ reason: '同一幂等键但内容不同' }),
      { now: () => FIXED_NOW },
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) {
      throw new Error('expected idempotency conflict');
    }
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.error.httpStatus).toBe(409);
    expect(defaultMoldStore.requests.get(REQUEST_ID)?.version).toBe('4');
  });

  it('乐观锁冲突：expectedVersion 过期返回 VERSION_CONFLICT', async () => {
    const result = await reviseMaintenanceRequest(
      withPayload(makeRequest(), { request: { id: REQUEST_ID, expectedVersion: '2' } }),
      { now: () => FIXED_NOW },
    );

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected version conflict');
    }
    expect(result.error.code).toBe('VERSION_CONFLICT');
    expect(result.error.httpStatus).toBe(409);
    expect(result.error.details.actualVersion).toBe('3');
    expect(defaultMoldStore.requests.get(REQUEST_ID)?.version).toBe('3');
  });

  it('资源不存在：未知保养请求或未知模具返回 NOT_FOUND', async () => {
    const unknownRequest = await reviseMaintenanceRequest(
      withPayload(makeRequest(), { request: { id: OTHER_REQUEST_ID, expectedVersion: '1' } }),
      { now: () => FIXED_NOW },
    );
    expect(unknownRequest.ok).toBe(false);
    if (unknownRequest.ok) {
      throw new Error('expected not found');
    }
    expect(unknownRequest.error.code).toBe('NOT_FOUND');
    expect(unknownRequest.error.httpStatus).toBe(404);

    const unknownMold = await reviseMaintenanceRequest(
      withPayload(makeRequest({ idempotencyKey: 'idem-mold-revise-0002' }), {
        mold: { id: OTHER_REQUEST_ID, expectedVersion: '1' },
      }),
      { now: () => FIXED_NOW },
    );
    expect(unknownMold.ok).toBe(false);
    if (unknownMold.ok) {
      throw new Error('expected not found');
    }
    expect(unknownMold.error.code).toBe('NOT_FOUND');
    expect(unknownMold.error.details.entity).toBe('mold');
  });
});
