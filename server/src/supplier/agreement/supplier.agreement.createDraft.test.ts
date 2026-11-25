import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  DRAFT_OBJECT_TYPE,
  createInMemoryRepo,
  handleCreateDraft,
  type CreateDraftDeps,
  type CreateDraftRequest,
  type CreateDraftResponse,
  type HandlerError,
  type HandlerResult,
  type ObjectVersionSeed,
  type ValidationIssue,
} from './supplier.agreement.createDraft.handler.js';

const SUPPLIER_ID = '11111111-1111-4111-8111-111111111111';
const SPEC_REVISION_ID = '22222222-2222-4222-8222-222222222222';
const OPERATION_TYPE_ID = '33333333-3333-4333-8333-333333333333';
const PRICE_UOM_ID = '44444444-4444-4444-8444-444444444444';
const CAPACITY_UOM_ID = '55555555-5555-4555-8555-555555555555';
const APPROVAL_REF = '66666666-6666-4666-8666-666666666666';
const DEPENDENCY_SNAPSHOT_ID = '77777777-7777-4777-8777-777777777777';
const COMPLETED_AT = '2025-03-04T05:06:07.000Z';

const SEED: readonly ObjectVersionSeed[] = [
  { objectType: 'supplier', objectId: SUPPLIER_ID, version: 1 },
  { objectType: 'specRevision', objectId: SPEC_REVISION_ID, version: 3 },
  { objectType: 'operationType', objectId: OPERATION_TYPE_ID, version: 1 },
  { objectType: 'priceUom', objectId: PRICE_UOM_ID, version: 1 },
  { objectType: 'capacityUom', objectId: CAPACITY_UOM_ID, version: 1 },
];

function buildRequest(overrides: Partial<CreateDraftRequest> = {}): CreateDraftRequest {
  const base: CreateDraftRequest = {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-supplier-agreement-0001',
    businessDate: '2025-03-04',
    reason: '建立供应商价格能力协议修订草稿',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      supplier: { id: SUPPLIER_ID, expectedVersion: 1 },
      specRevision: { id: SPEC_REVISION_ID, expectedVersion: 3 },
      operationType: { id: OPERATION_TYPE_ID, expectedVersion: 1 },
      unitPrice: '1234.56789012',
      currencyCode: 'CNY',
      priceUom: { id: PRICE_UOM_ID, expectedVersion: 1 },
      normalCapacity: '1000.000000',
      maximumCapacity: '1200.500000',
      capacityUom: { id: CAPACITY_UOM_ID, expectedVersion: 1 },
      capacityPeriodDays: 7,
      leadDays: 3,
    },
  };
  return {
    ...base,
    ...overrides,
    payload: { ...base.payload, ...(overrides.payload ?? {}) },
  };
}

function buildDeps(seed: readonly ObjectVersionSeed[] = SEED): CreateDraftDeps {
  let counter = 0;
  return {
    repo: createInMemoryRepo(seed),
    now: () => new Date(COMPLETED_AT),
    newId: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

function expectOk(result: HandlerResult): CreateDraftResponse {
  if (!result.ok) {
    throw new Error(`expected ok result, got error: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

function expectErr(result: HandlerResult): HandlerError {
  if (result.ok) {
    throw new Error(`expected error result, got value: ${JSON.stringify(result.value)}`);
  }
  return result.error;
}

function issuesOf(error: HandlerError): readonly ValidationIssue[] {
  const details = error.details;
  if (details === undefined) return [];
  const raw = details.issues;
  if (!Array.isArray(raw)) return [];
  return raw as readonly ValidationIssue[];
}

describe('supplier.agreement.createDraft', () => {
  it('正常路径：建立草稿并返回 completed 回执', async () => {
    const deps = buildDeps();
    const result = await handleCreateDraft(buildRequest(), deps);
    const response = expectOk(result);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('idem-supplier-agreement-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(COMPLETED_AT);
    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: DRAFT_OBJECT_TYPE, objectId: response.result.draftId, version: 1 },
    ]);

    const drafts = await deps.repo.listDrafts();
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.businessDate).toBe('2025-03-04');
    expect(drafts[0]?.payload.currencyCode).toBe('CNY');
  });

  it('参数非法：必填缺失 / 未知属性 → INVALID_ARGUMENT', async () => {
    const deps = buildDeps();

    const missingReason = { ...buildRequest(), reason: '' };
    const errorA = expectErr(await handleCreateDraft(missingReason, deps));
    expect(errorA.code).toBe('INVALID_ARGUMENT');
    expect(issuesOf(errorA).some((issue) => issue.path === '$.reason')).toBe(true);

    const unknownProp = { ...buildRequest(), surprise: true };
    const errorB = expectErr(await handleCreateDraft(unknownProp, deps));
    expect(errorB.code).toBe('INVALID_ARGUMENT');
    expect(issuesOf(errorB).some((issue) => issue.path === '$.surprise')).toBe(true);

    const badRef = { ...buildRequest(), approvalRef: 'not-a-uuid' };
    const errorC = expectErr(await handleCreateDraft(badRef, deps));
    expect(errorC.code).toBe('INVALID_ARGUMENT');
    expect(issuesOf(errorC).some((issue) => issue.path === '$.approvalRef')).toBe(true);

    const notAnObject = expectErr(await handleCreateDraft(null, deps));
    expect(notAnObject.code).toBe('INVALID_ARGUMENT');

    expect(await deps.repo.listDrafts()).toHaveLength(0);
  });

  it('参数非法：payload 语义（币种格式、最大能力小于正常能力）', async () => {
    const deps = buildDeps();

    const badCurrency = buildRequest({
      payload: { ...buildRequest().payload, currencyCode: 'cny' },
    });
    const errorA = expectErr(await handleCreateDraft(badCurrency, deps));
    expect(errorA.code).toBe('INVALID_ARGUMENT');
    expect(issuesOf(errorA).some((issue) => issue.path === '$.payload.currencyCode')).toBe(true);

    const badCapacity = buildRequest({
      payload: {
        ...buildRequest().payload,
        normalCapacity: '2000.000000',
        maximumCapacity: '1999.999999',
      },
    });
    const errorB = expectErr(await handleCreateDraft(badCapacity, deps));
    expect(errorB.code).toBe('INVALID_ARGUMENT');
    expect(issuesOf(errorB).some((issue) => issue.path === '$.payload.maximumCapacity')).toBe(true);

    const badUom = buildRequest({
      payload: {
        ...buildRequest().payload,
        priceUom: { id: 'not-a-uuid', expectedVersion: 1 },
      },
    });
    const errorC = expectErr(await handleCreateDraft(badUom, deps));
    expect(errorC.code).toBe('INVALID_ARGUMENT');
    expect(issuesOf(errorC).some((issue) => issue.path === '$.payload.priceUom.id')).toBe(true);
  });

  it('重复提交（幂等）：同键同体只落一次库，第二次标记 replayed', async () => {
    const deps = buildDeps();
    const request = buildRequest();

    const first = expectOk(await handleCreateDraft(request, deps));
    const second = expectOk(await handleCreateDraft(buildRequest(), deps));

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);
    expect(second.receipt.replayed).toBe(true);
    expect(first.receipt.replayed).toBe(false);
    expect(await deps.repo.listDrafts()).toHaveLength(1);
  });

  it('幂等键复用但请求体不同 → IDEMPOTENCY_KEY_REUSED', async () => {
    const deps = buildDeps();
    expectOk(await handleCreateDraft(buildRequest(), deps));

    const conflicting = buildRequest({ reason: '同一个幂等键但改了口径' });
    const error = expectErr(await handleCreateDraft(conflicting, deps));

    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.details?.idempotencyKey).toBe('idem-supplier-agreement-0001');
    expect(await deps.repo.listDrafts()).toHaveLength(1);
  });

  it('引用对象不存在 → OBJECT_NOT_FOUND', async () => {
    const seed = SEED.filter((item) => item.objectType !== 'priceUom');
    const deps = buildDeps(seed);

    const error = expectErr(await handleCreateDraft(buildRequest(), deps));
    expect(error.code).toBe('OBJECT_NOT_FOUND');
    expect(error.details?.objectType).toBe('priceUom');
    expect(error.details?.objectId).toBe(PRICE_UOM_ID);
    expect(await deps.repo.listDrafts()).toHaveLength(0);
  });

  it('乐观锁冲突 → VERSION_CONFLICT', async () => {
    const deps = buildDeps();
    const stale = buildRequest({
      payload: {
        ...buildRequest().payload,
        specRevision: { id: SPEC_REVISION_ID, expectedVersion: 2 },
      },
    });

    const error = expectErr(await handleCreateDraft(stale, deps));
    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.details?.expectedVersion).toBe(2);
    expect(error.details?.actualVersion).toBe(3);
    expect(await deps.repo.listDrafts()).toHaveLength(0);
  });
});
