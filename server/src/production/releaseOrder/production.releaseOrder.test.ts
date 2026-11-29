import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  SCHEMA_VERSION,
  SOURCE_CONTENT_CONTRACT_CODE,
  createDefaultDeps,
  handleReleaseOrder,
  validateReleaseOrderRequest,
  type ReleaseOrderRequest,
} from './production.releaseOrder.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;

const DRAFT_ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const SNAPSHOT_ID = '33333333-3333-4333-8333-333333333333';
const REPORT_ID = '44444444-4444-4444-8444-444444444444';
const POLICY_ID = '55555555-5555-4555-8555-555555555555';
const APPROVAL_REF = '66666666-6666-4666-8666-666666666666';
const CONTENT_DIGEST = 'a'.repeat(64);

function validRequest(): ReleaseOrderRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-release-0001',
    businessDate: '2025-03-04',
    reason: '客户订单取消，释放草稿占用的来源',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      draft: { id: DRAFT_ID, expectedVersion: '7' },
      contentDigest: CONTENT_DIGEST,
      dependencySnapshotId: SNAPSHOT_ID,
      validationReportId: REPORT_ID,
      releasePolicyRevisionId: POLICY_ID,
      productionApprovalBinding: { id: APPROVAL_ID, expectedVersion: '3' },
      sourceContentContractCode: SOURCE_CONTENT_CONTRACT_CODE,
    },
  };
}

describe('production.releaseOrder', () => {
  it('正常路径：释放草稿并返回 completed 回执与 released 结果', async () => {
    const deps = createDefaultDeps();
    deps.now = () => new Date('2025-03-04T05:06:07.000Z');

    const outcome = await handleReleaseOrder(validRequest(), deps);
    if (!outcome.ok) {
      throw new Error(`unexpected failure: ${JSON.stringify(outcome.error)}`);
    }

    const { receipt, result, status } = outcome.value;
    expect(status).toBe('completed');
    expect(receipt.commandCode).toBe(COMMAND_CODE);
    expect(receipt.resultKind).toBe('posted');
    expect(receipt.replayed).toBe(false);
    expect(receipt.idempotencyKey).toBe('idem-release-0001');
    expect(receipt.completedAt).toBe('2025-03-04T05:06:07.000Z');
    expect(receipt.receiptId).toMatch(UUID_PATTERN);
    expect(receipt.affectedObjects.length).toBeGreaterThan(0);
    expect(receipt.affectedObjects.every((object) => object.revisionRef.kind === 'cas')).toBe(true);

    expect(result.state).toBe('released');
    expect(result.sourceDraftId).toBe(DRAFT_ID);
    expect(result.productionOrderId).toMatch(UUID_PATTERN);
    expect(result.customerEligibility.complete).toBe(true);
    expect(result.customerEligibility.eligibility).toBe('eligible');
    expect(result.customerEligibility.archive.sha256).toBe(CONTENT_DIGEST);
    expect(result.customerEligibility.applicationIds.length).toBe(1);

    // 草稿 CAS 版本推进一格
    const draftObject = receipt.affectedObjects.find((object) => object.objectId === DRAFT_ID);
    expect(draftObject?.revisionRef.committedVersion).toBe('8');
  });

  it('参数非法：schemaVersion 不符 / UUID 非法 / 日期非法返回 400 且带字段路径', async () => {
    const outcome = await handleReleaseOrder({
      ...validRequest(),
      schemaVersion: 'u21-wrong-version',
      approvalRef: 'not-a-uuid',
      businessDate: '2025-02-30',
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      throw new Error('expected validation failure');
    }
    expect(outcome.error.code).toBe('E_INVALID_REQUEST');
    expect(outcome.error.status).toBe(400);

    const paths = outcome.error.issues.map((issue) => issue.path);
    expect(paths).toContain('$.schemaVersion');
    expect(paths).toContain('$.approvalRef');
    expect(paths).toContain('$.businessDate');
  });

  it('参数非法：payload 缺失 / 摘要长度错 / CAS 版本越界', async () => {
    const request = validRequest();
    const broken = {
      ...request,
      payload: {
        ...request.payload,
        contentDigest: 'zz',
        draft: { id: DRAFT_ID, expectedVersion: '9223372036854775808' },
      },
    };

    const outcome = await handleReleaseOrder(broken);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      throw new Error('expected validation failure');
    }
    const paths = outcome.error.issues.map((issue) => issue.path);
    expect(paths).toContain('$.payload.contentDigest');
    expect(paths).toContain('$.payload.draft.expectedVersion');

    const missingPayload = validateReleaseOrderRequest({
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: 'idem-release-0002',
      businessDate: '2025-03-04',
      reason: 'x',
      approvalRef: APPROVAL_REF,
      dependencySnapshotId: SNAPSHOT_ID,
    });
    expect(missingPayload.ok).toBe(false);
    if (missingPayload.ok) {
      throw new Error('expected validation failure');
    }
    expect(missingPayload.issues.map((issue) => issue.path)).toContain('$.payload');
  });

  it('参数非法：出现未知字段（additionalProperties=false）', async () => {
    const outcome = await handleReleaseOrder({ ...validRequest(), extraField: true });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      throw new Error('expected validation failure');
    }
    expect(outcome.error.issues.map((issue) => issue.path)).toContain('$.extraField');
  });

  it('重复提交（幂等）：同键同体重放同一回执，replayed 由 false 变 true', async () => {
    const deps = createDefaultDeps();
    let tick = 0;
    deps.now = () => new Date(Date.UTC(2025, 0, 1, 0, 0, tick));

    const first = await handleReleaseOrder(validRequest(), deps);
    tick = 30;
    const second = await handleReleaseOrder(validRequest(), deps);

    if (!first.ok || !second.ok) {
      throw new Error('expected both submissions to succeed');
    }

    expect(first.value.receipt.replayed).toBe(false);
    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.completedAt).toBe(first.value.receipt.completedAt);
    expect(second.value.result.productionOrderId).toBe(first.value.result.productionOrderId);
    expect(second.value.receipt.affectedObjects).toEqual(first.value.receipt.affectedObjects);
    expect(deps.store.size).toBe(1);
  });

  it('重复提交（冲突）：同键不同体返回 409 E_IDEMPOTENCY_CONFLICT', async () => {
    const deps = createDefaultDeps();
    const first = await handleReleaseOrder(validRequest(), deps);
    expect(first.ok).toBe(true);

    const second = await handleReleaseOrder({ ...validRequest(), reason: '换了原因的二次提交' }, deps);
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error('expected idempotency conflict');
    }
    expect(second.error.code).toBe('E_IDEMPOTENCY_CONFLICT');
    expect(second.error.status).toBe(409);
    expect(second.error.issues[0]?.path).toBe('$.idempotencyKey');
    expect(deps.store.size).toBe(1);
  });

  it('回执中的摘要与标识形态符合契约（uuid / 64 位十六进制）', async () => {
    const deps = createDefaultDeps();
    const outcome = await handleReleaseOrder(validRequest(), deps);
    if (!outcome.ok) {
      throw new Error('unexpected failure');
    }
    for (const object of outcome.value.receipt.affectedObjects) {
      expect(object.objectId).toMatch(UUID_PATTERN);
    }
    expect(outcome.value.result.customerEligibility.archive.id).toMatch(UUID_PATTERN);
    expect(outcome.value.result.customerEligibility.archive.schemaRevisionId).toMatch(UUID_PATTERN);
    expect(outcome.value.result.customerEligibility.archive.sha256).toMatch(HEX64_PATTERN);
    expect(outcome.value.result.customerEligibility.applicationIds[0]).toMatch(UUID_PATTERN);
  });
});
