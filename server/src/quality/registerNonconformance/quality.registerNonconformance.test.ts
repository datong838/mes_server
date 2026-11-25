import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryQualityStore,
  PAGE_SIZE,
  registerNonconformance,
  type DraftRecord,
} from './quality.registerNonconformance.handler.js';

const DRAFT_ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_REF = '22222222-2222-4222-8222-222222222222';
const SNAPSHOT_ID = '33333333-3333-4333-8333-333333333333';
const VALIDATION_REPORT_ID = '44444444-4444-4444-8444-444444444444';
const DIGEST = 'a'.repeat(64);

function makeStore(lineCount = 2, draftVersion = 3): InMemoryQualityStore {
  const draft: DraftRecord = {
    id: DRAFT_ID,
    version: draftVersion,
    lines: Array.from({ length: lineCount }, (_unused, index) => ({
      clientLineKey: `line-${index + 1}`,
    })),
  };
  return new InMemoryQualityStore({ drafts: [draft], verifiedApprovalRefs: [APPROVAL_REF] });
}

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-key-0001',
    businessDate: '2024-05-06',
    reason: '来料检验尺寸超差，需登记不符合来源',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      draft: { id: DRAFT_ID, expectedVersion: 3 },
      contentDigest: DIGEST,
      dependencySnapshotId: SNAPSHOT_ID,
      validationReportId: VALIDATION_REPORT_ID,
    },
  };
}

describe('quality.registerNonconformance', () => {
  it('正常路径：登记成功返回 completed 回执与正式行映射', async () => {
    const store = makeStore();
    const result = await registerNonconformance(validRequest(), store);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.httpStatus).toBe(201);
    expect(result.body.status).toBe('completed');
    expect(result.body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(result.body.receipt.resultKind).toBe('recorded');
    expect(result.body.receipt.replayed).toBe(false);
    expect(result.body.receipt.idempotencyKey).toBe('idem-key-0001');
    expect(result.body.receipt.completedAt).toMatch(/(?:Z|[+-][0-9]{2}:[0-9]{2})$/);
    expect(result.body.receipt.affectedObjects.length).toBeGreaterThanOrEqual(1);
    expect(result.body.receipt.affectedObjects.length).toBeLessThanOrEqual(PAGE_SIZE);

    expect(result.body.result.state).toBe('open');
    expect(result.body.result.sourceDraftId).toBe(DRAFT_ID);
    expect(result.body.result.lineMappings).toHaveLength(2);
    expect(result.body.result.lineMappings[0]?.clientLineKey).toBe('line-1');
    expect(result.body.result.lineMappings[0]?.version).toBe(1);
    expect(result.body.result.hasMore).toBe(false);
    expect(result.body.result.nextCursor).toBeUndefined();

    expect(store.countNonconformances()).toBe(1);
  });

  it('参数非法：缺字段、摘要格式错误、未知字段均被拒绝且给出字段路径', async () => {
    const store = makeStore();

    const missingReason = validRequest();
    delete missingReason.reason;
    const resMissing = await registerNonconformance(missingReason, store);
    expect(resMissing.ok).toBe(false);
    if (resMissing.ok) return;
    expect(resMissing.httpStatus).toBe(400);
    expect(resMissing.error.code).toBe('INVALID_ARGUMENT');
    expect(resMissing.error.issues?.map((issue) => issue.path)).toContain('reason');

    const badDigest = validRequest();
    (badDigest.payload as Record<string, unknown>).contentDigest = 'NOT-A-DIGEST';
    const resDigest = await registerNonconformance(badDigest, store);
    expect(resDigest.ok).toBe(false);
    if (resDigest.ok) return;
    expect(resDigest.error.issues?.map((issue) => issue.path)).toContain('payload.contentDigest');

    const unknownField = validRequest();
    unknownField.unexpectedField = true;
    const resUnknown = await registerNonconformance(unknownField, store);
    expect(resUnknown.ok).toBe(false);
    if (resUnknown.ok) return;
    expect(resUnknown.error.issues?.map((issue) => issue.path)).toContain('unexpectedField');

    const wrongSchema = validRequest();
    wrongSchema.schemaVersion = 'u21-core.2';
    const resSchema = await registerNonconformance(wrongSchema, store);
    expect(resSchema.ok).toBe(false);
    if (resSchema.ok) return;
    expect(resSchema.error.issues?.map((issue) => issue.path)).toContain('schemaVersion');

    const resNotObject = await registerNonconformance(null, store);
    expect(resNotObject.ok).toBe(false);
    if (resNotObject.ok) return;
    expect(resNotObject.httpStatus).toBe(400);
    expect(resNotObject.error.code).toBe('INVALID_ARGUMENT');

    expect(store.countNonconformances()).toBe(0);
  });

  it('重复提交：相同幂等键与相同内容返回同一回执且 replayed=true，不产生新对象', async () => {
    const store = makeStore();
    const first = await registerNonconformance(validRequest(), store);
    const second = await registerNonconformance(validRequest(), store);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.httpStatus).toBe(200);
    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.receipt.completedAt).toBe(first.body.receipt.completedAt);
    expect(second.body.result.nonconformanceId).toBe(first.body.result.nonconformanceId);
    expect(second.body.result.lineMappings.map((m) => m.formalLineId)).toEqual(
      first.body.result.lineMappings.map((m) => m.formalLineId),
    );
    expect(store.countNonconformances()).toBe(1);
  });

  it('重复提交冲突：同一幂等键但内容不同返回 409 IDEMPOTENCY_CONFLICT', async () => {
    const store = makeStore();
    const first = await registerNonconformance(validRequest(), store);
    expect(first.ok).toBe(true);

    const conflicting = validRequest();
    conflicting.reason = '完全不同的原因文本';
    const resConflict = await registerNonconformance(conflicting, store);

    expect(resConflict.ok).toBe(false);
    if (resConflict.ok) return;
    expect(resConflict.httpStatus).toBe(409);
    expect(resConflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(store.countNonconformances()).toBe(1);
  });

  it('版本冲突：expectedVersion 与草稿当前版本不一致返回 409 VERSION_CONFLICT', async () => {
    const store = makeStore(2, 5);
    const request = validRequest();
    (request.payload as Record<string, unknown>).draft = { id: DRAFT_ID, expectedVersion: 4 };

    const result = await registerNonconformance(request, store);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.httpStatus).toBe(409);
    expect(result.error.code).toBe('VERSION_CONFLICT');
    expect(store.countNonconformances()).toBe(0);
  });

  it('草稿不存在：返回 404 DRAFT_NOT_FOUND', async () => {
    const store = makeStore();
    const request = validRequest();
    const unknownDraftId = '99999999-9999-4999-8999-999999999999';
    (request.payload as Record<string, unknown>).draft = {
      id: unknownDraftId,
      expectedVersion: 3,
    };

    const result = await registerNonconformance(request, store);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.httpStatus).toBe(404);
    expect(result.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('批准身份未核验：approvalRef 非法通过核验时返回 422 APPROVAL_NOT_VERIFIED', async () => {
    const store = makeStore();
    const request = validRequest();
    request.approvalRef = '55555555-5555-4555-8555-555555555555';

    const result = await registerNonconformance(request, store);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.httpStatus).toBe(422);
    expect(result.error.code).toBe('APPROVAL_NOT_VERIFIED');
    expect(store.countNonconformances()).toBe(0);
  });

  it('行映射超过上限：分页返回 500 条并带 nextCursor', async () => {
    const store = makeStore(PAGE_SIZE + 1);
    const result = await registerNonconformance(validRequest(), store);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.result.lineMappings).toHaveLength(PAGE_SIZE);
    expect(result.body.result.hasMore).toBe(true);
    expect(result.body.result.nextCursor).toBe(`offset:${PAGE_SIZE}`);
    expect(result.body.receipt.affectedObjects.length).toBeLessThanOrEqual(PAGE_SIZE);
  });
});
