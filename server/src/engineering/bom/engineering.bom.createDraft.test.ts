import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  createBomCreateDraftHandler,
  EngineeringBomCreateDraftError,
  ERROR_CODES,
  InMemoryCreateDraftRepo,
  parseCreateDraftRequest,
  type CreateDraftHandler,
  type CreateDraftResponse,
} from './engineering.bom.createDraft.handler.js';

const APPROVAL_REF = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT_ID = '22222222-2222-4222-8222-222222222222';
const ROUTE_ID = '33333333-3333-4333-8333-333333333333';
const UOM_ID = '44444444-4444-4444-8444-444444444444';
const POLICY_REVISION_ID = '55555555-5555-4555-8555-555555555555';
const MATERIAL_A = '66666666-6666-4666-8666-666666666666';
const MATERIAL_B = '77777777-7777-4777-8777-777777777777';

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-engineering-formula.1',
    idempotencyKey: 'idem-0001',
    businessDate: '2025-01-02',
    reason: '建立 BOM 草稿',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      schemaVersion: 'engineering.bom.program-bound.1',
      routeDraft: { id: ROUTE_ID, expectedVersion: '7' },
      quantityBasis: {
        basisQuantity: '12.5',
        basisUom: { id: UOM_ID, expectedVersion: '9223372036854775807' },
      },
      quantityPolicyRevisionId: POLICY_REVISION_ID,
      lines: [
        { clientLineKey: 'L1', materialId: MATERIAL_A, quantity: '2' },
        { clientLineKey: 'L2', materialId: MATERIAL_B, quantity: '3' },
      ],
    },
  };
}

function cloneRequest(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(validRequest())) as Record<string, unknown>;
}

function payloadOf(request: Record<string, unknown>): Record<string, unknown> {
  const payload = request.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('payload 不是对象');
  }
  return payload as Record<string, unknown>;
}

interface Harness {
  readonly handler: CreateDraftHandler;
  readonly repo: InMemoryCreateDraftRepo;
}

function makeHarness(repo: InMemoryCreateDraftRepo = new InMemoryCreateDraftRepo()): Harness {
  let counter = 0;
  const handler = createBomCreateDraftHandler({
    repo,
    now: () => new Date('2025-01-02T03:04:05.000Z'),
    newId: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`;
    },
  });
  return { handler, repo };
}

async function captureError(promise: Promise<unknown>): Promise<EngineeringBomCreateDraftError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EngineeringBomCreateDraftError) return error;
    throw error;
  }
  throw new Error('期望抛出 EngineeringBomCreateDraftError，但调用成功返回了');
}

describe('engineering.bom.createDraft handler', () => {
  it('正常路径：返回 completed 回执与 draft 结果并落库草稿', async () => {
    const { handler, repo } = makeHarness();

    const response: CreateDraftResponse = await handler(validRequest());

    expect(response.status).toBe('completed');
    expect(response.schemaVersion).toBe('u21-engineering-formula.1');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-01-02T03:04:05.000Z');
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects[0]?.objectType).toBe('engineering.bom.draft');

    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe('1');
    expect(response.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.result.bodyContractCode).toBe('engineering.bom.program-bound.1');
    expect(response.result.bomStructureKind).toBe('fixed_nested');

    const stored = await repo.getDraft(response.result.draftId);
    expect(stored).toBeDefined();
    expect(stored?.draftRevisionId).toBe(response.result.draftRevisionId);
    expect(stored?.contentDigest).toBe(response.result.contentDigest);
    expect(repo.draftCount).toBe(1);
  });

  it('参数非法：缺失 reason / 非法 approvalRef 时返回 INVALID_REQUEST 与字段级 issues', async () => {
    const { handler } = makeHarness();

    const missingReason = cloneRequest();
    Reflect.deleteProperty(missingReason, 'reason');
    const missingReasonError = await captureError(handler(missingReason));
    expect(missingReasonError.code).toBe(ERROR_CODES.INVALID_REQUEST);
    expect(missingReasonError.httpStatus).toBe(400);
    expect(missingReasonError.issues.map((issue) => issue.path)).toContain('$.reason');

    const badApproval = cloneRequest();
    badApproval.approvalRef = 'not-a-uuid';
    badApproval.businessDate = '2025-02-30';
    const badApprovalError = await captureError(handler(badApproval));
    expect(badApprovalError.code).toBe(ERROR_CODES.INVALID_REQUEST);
    const paths = badApprovalError.issues.map((issue) => issue.path);
    expect(paths).toContain('$.approvalRef');
    expect(paths).toContain('$.businessDate');
  });

  it('参数非法：expectedVersion 非正 BIGINT、数量格式错误、lines 为空', async () => {
    const { handler } = makeHarness();

    const request = cloneRequest();
    const payload = payloadOf(request);
    payload.routeDraft = { id: ROUTE_ID, expectedVersion: '0' };
    payload.quantityBasis = {
      basisQuantity: '0001.50',
      basisUom: { id: UOM_ID, expectedVersion: '9223372036854775808' },
    };
    payload.lines = [];

    const error = await captureError(handler(request));
    expect(error.code).toBe(ERROR_CODES.INVALID_REQUEST);
    const paths = error.issues.map((issue) => issue.path);
    expect(paths).toContain('$.payload.routeDraft.expectedVersion');
    expect(paths).toContain('$.payload.quantityBasis.basisQuantity');
    expect(paths).toContain('$.payload.quantityBasis.basisUom.expectedVersion');
    expect(paths).toContain('$.payload.lines');
  });

  it('参数非法：未知字段与重复 clientLineKey 被拒绝', async () => {
    const { handler } = makeHarness();

    const withUnknown = cloneRequest();
    withUnknown.extraField = true;
    const unknownError = await captureError(handler(withUnknown));
    expect(unknownError.code).toBe(ERROR_CODES.INVALID_REQUEST);
    expect(unknownError.issues.map((issue) => issue.path)).toContain('$.extraField');

    const duplicateLines = cloneRequest();
    payloadOf(duplicateLines).lines = [
      { clientLineKey: 'L1', materialId: MATERIAL_A, quantity: '1' },
      { clientLineKey: 'L1', materialId: MATERIAL_B, quantity: '1' },
    ];
    const duplicateError = await captureError(handler(duplicateLines));
    expect(duplicateError.code).toBe(ERROR_CODES.INVALID_REQUEST);
    expect(duplicateError.issues.map((issue) => issue.path)).toContain(
      '$.payload.lines[1].clientLineKey',
    );

    const nonObject = await captureError(handler(null));
    expect(nonObject.code).toBe(ERROR_CODES.INVALID_REQUEST);
    expect(nonObject.issues.map((issue) => issue.path)).toContain('$');
  });

  it('重复提交：相同 idempotencyKey 与相同内容返回同一回执且 replayed=true', async () => {
    const { handler, repo } = makeHarness();

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftRevisionId).toBe(first.result.draftRevisionId);
    expect(second.result.contentDigest).toBe(first.result.contentDigest);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(repo.draftCount).toBe(1);
    expect(repo.idempotencyCount).toBe(1);
  });

  it('重复提交：同一 idempotencyKey 不同内容返回 IDEMPOTENCY_CONFLICT（409）', async () => {
    const { handler, repo } = makeHarness();

    const first = await handler(validRequest());

    const conflicting = cloneRequest();
    conflicting.reason = '另一个不同的原因';
    const error = await captureError(handler(conflicting));

    expect(error.code).toBe(ERROR_CODES.IDEMPOTENCY_CONFLICT);
    expect(error.httpStatus).toBe(409);
    expect(error.issues.map((issue) => issue.path)).toContain('$.idempotencyKey');
    expect(repo.draftCount).toBe(1);

    const replay = await handler(validRequest());
    expect(replay.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(replay.receipt.replayed).toBe(true);
  });

  it('重复提交：共享 repo 的不同 handler 实例同样幂等', async () => {
    const repo = new InMemoryCreateDraftRepo();
    const handlerA = makeHarness(repo).handler;
    const handlerB = makeHarness(repo).handler;

    const first = await handlerA(validRequest());
    const second = await handlerB(validRequest());

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.replayed).toBe(true);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(repo.draftCount).toBe(1);
  });

  it('入参校验函数可直接复用：校验通过时返回规范化请求', () => {
    const parsed = parseCreateDraftRequest(validRequest());
    expect(parsed.schemaVersion).toBe('u21-engineering-formula.1');
    expect(parsed.payload.schemaVersion).toBe('engineering.bom.program-bound.1');
    expect(parsed.payload.lines).toHaveLength(2);
    expect(parsed.payload.lines[0]?.clientLineKey).toBe('L1');
    expect(parsed.payload.quantityBasis.basisUom.expectedVersion).toBe('9223372036854775807');
  });
});
