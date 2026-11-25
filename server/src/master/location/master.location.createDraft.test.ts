import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  DRAFT_OBJECT_TYPE,
  InMemoryMasterLocationDraftRepo,
  MasterLocationCreateDraftHandler,
  MasterLocationError,
  createMasterLocationCreateDraftHandler,
} from './master.location.createDraft.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WAREHOUSE_ID = '5a6b7c8d-1e2f-4a3b-9c4d-5e6f7a8b9c0d';
const EVIDENCE_ID = '9c8b7a65-4f3e-4d2c-8b1a-0f9e8d7c6b5a';
const POLICY_ID = '3f2b0d1c-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const APPROVAL_ID = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const SNAPSHOT_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const TARGET_ID = '7d8e9f0a-1b2c-4d3e-9f4a-5b6c7d8e9f0a';

interface Sut {
  handler: MasterLocationCreateDraftHandler;
  repo: InMemoryMasterLocationDraftRepo;
}

function makeSut(): Sut {
  const repo = new InMemoryMasterLocationDraftRepo();
  let sequence = 0;
  const handler = createMasterLocationCreateDraftHandler({
    repo,
    clock: () => new Date('2024-05-06T08:00:00.000Z'),
    newId: () => `11111111-1111-4111-8111-${String((sequence += 1)).padStart(12, '0')}`,
  });
  return { handler, repo };
}

function makeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-loc-0001',
    businessDate: '2024-05-06',
    reason: '新增成品库位以满足上线盘点要求',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      fields: {
        warehouseId: { id: WAREHOUSE_ID, expectedVersion: 3 },
        code: 'A-01-01',
        name: '成品库位 A-01-01',
      },
      sourceEvidenceRevisionIds: [EVIDENCE_ID],
      policyRevisionId: POLICY_ID,
    },
    ...overrides,
  };
}

async function captureError(
  handler: MasterLocationCreateDraftHandler,
  body: unknown,
): Promise<MasterLocationError> {
  try {
    await handler.handle(body);
  } catch (error) {
    if (error instanceof MasterLocationError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected handler to reject, but it resolved successfully');
}

describe('master.location.createDraft', () => {
  it('正常路径：创建库位变更草稿并返回 completed 回执', async () => {
    const { handler, repo } = makeSut();

    const response = await handler.handle(makeBody());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-loc-0001');
    expect(response.receipt.receiptId).toMatch(UUID_PATTERN);
    expect(response.receipt.completedAt).toBe('2024-05-06T08:00:00.000Z');
    expect(response.receipt.completedAt).toMatch(/(?:Z|[+-][0-9]{2}:[0-9]{2})$/);

    expect(response.result.changeKind).toBe('create');
    expect(response.result.draftVersion).toBe(1);
    expect(response.result.draftId).toMatch(UUID_PATTERN);

    expect(response.receipt.affectedObjects).toHaveLength(1);
    expect(response.receipt.affectedObjects[0]?.objectType).toBe(DRAFT_OBJECT_TYPE);
    expect(response.receipt.affectedObjects[0]?.objectId).toBe(response.result.draftId);
    expect(response.receipt.affectedObjects[0]?.version).toBe(1);

    const stored = await repo.findDraft(response.result.draftId);
    expect(stored?.idempotencyKey).toBe('idem-loc-0001');
    expect(stored?.businessDate).toBe('2024-05-06');
  });

  it('spec 允许 target 缺省时按 create 解释，带 target 时按 amend 解释', async () => {
    const { handler } = makeSut();

    const amended = await handler.handle(
      makeBody({
        idempotencyKey: 'idem-loc-amend-0001',
        payload: {
          target: { id: TARGET_ID, expectedVersion: 2 },
          fields: {
            warehouseId: { id: WAREHOUSE_ID, expectedVersion: 3 },
            code: 'A-01-02',
            name: '成品库位 A-01-02',
          },
          sourceEvidenceRevisionIds: [EVIDENCE_ID],
          policyRevisionId: POLICY_ID,
        },
      }),
    );

    expect(amended.result.changeKind).toBe('amend');
    expect(amended.receipt.replayed).toBe(false);
  });

  it('参数非法：缺字段、额外属性、非法 uuid、空证据列表均返回 INVALID_ARGUMENT', async () => {
    const { handler } = makeSut();

    const missingReason = await captureError(handler, makeBody({ reason: '' }));
    expect(missingReason.code).toBe('INVALID_ARGUMENT');
    expect(missingReason.httpStatus).toBe(400);
    expect(missingReason.details.some((issue) => issue.path === '$.reason')).toBe(true);

    const extraKey = await captureError(handler, makeBody({ unexpectedField: 'nope' }));
    expect(extraKey.code).toBe('INVALID_ARGUMENT');
    expect(extraKey.details.some((issue) => issue.path === '$.unexpectedField')).toBe(true);

    const badUuid = await captureError(handler, makeBody({ approvalRef: 'not-a-uuid' }));
    expect(badUuid.code).toBe('INVALID_ARGUMENT');
    expect(badUuid.details.some((issue) => issue.path === '$.approvalRef')).toBe(true);

    const badSchemaVersion = await captureError(handler, makeBody({ schemaVersion: 'u21-core.0' }));
    expect(badSchemaVersion.code).toBe('INVALID_ARGUMENT');
    expect(badSchemaVersion.details.some((issue) => issue.path === '$.schemaVersion')).toBe(true);

    const emptyEvidence = await captureError(
      handler,
      makeBody({
        payload: {
          fields: {
            warehouseId: { id: WAREHOUSE_ID, expectedVersion: 3 },
            code: 'A-01-01',
            name: '成品库位 A-01-01',
          },
          sourceEvidenceRevisionIds: [],
          policyRevisionId: POLICY_ID,
        },
      }),
    );
    expect(emptyEvidence.code).toBe('INVALID_ARGUMENT');
    expect(
      emptyEvidence.details.some(
        (issue) => issue.path === '$.payload.sourceEvidenceRevisionIds',
      ),
    ).toBe(true);

    const notAnObject = await captureError(handler, null);
    expect(notAnObject.code).toBe('INVALID_ARGUMENT');
    expect(notAnObject.httpStatus).toBe(400);
  });

  it('重复提交：同一 idempotencyKey + 同一报文体命中幂等重放', async () => {
    const { handler, repo } = makeSut();

    const first = await handler.handle(makeBody());
    const second = await handler.handle(makeBody());
    const third = await handler.handle(makeBody());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(third.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(third.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);

    const stored = await repo.findDraft(first.result.draftId);
    expect(stored?.draftId).toBe(first.result.draftId);
  });

  it('重复提交：同一 idempotencyKey 但报文体不同返回 IDEMPOTENCY_CONFLICT', async () => {
    const { handler } = makeSut();

    await handler.handle(makeBody());
    const conflict = await captureError(
      handler,
      makeBody({ reason: '原因被改写，属于不同的命令体' }),
    );

    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.httpStatus).toBe(409);
    expect(conflict.details.some((issue) => issue.path === '$.idempotencyKey')).toBe(true);
  });
});
