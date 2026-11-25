import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryDraftStore,
  PurchaseRequestError,
  SCHEMA_VERSION,
  createDraft,
  type HandlerDeps,
} from './purchase.request.createDraft.handler.js';

const SITE_ID = 'a1b2c3d4-1111-4111-8111-111111111111';
const ITEM_ID = 'a1b2c3d4-2222-4222-8222-222222222222';
const UOM_ID = 'a1b2c3d4-3333-4333-8333-333333333333';
const APPROVAL_ID = 'a1b2c3d4-4444-4444-8444-444444444444';
const SNAPSHOT_ID = 'a1b2c3d4-5555-4555-8555-555555555555';

interface MutableLine {
  clientLineKey: string;
  item: { id: string; expectedVersion: number };
  purpose: string;
  quantity: { value: string; uomId: string };
  neededOn?: string;
}

interface MutableRequest {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: {
    site: { id: string; expectedVersion: number };
    requestedOn: string;
    lines: MutableLine[];
  };
}

function makeRequest(): MutableRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-purchase-request-1',
    businessDate: '2024-05-06',
    reason: 'replenishment for production order WO-1001',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      site: { id: SITE_ID, expectedVersion: 3 },
      requestedOn: '2024-05-06',
      lines: [
        {
          clientLineKey: 'line-1',
          item: { id: ITEM_ID, expectedVersion: 7 },
          purpose: 'production',
          quantity: { value: '12.5', uomId: UOM_ID },
          neededOn: '2024-05-10',
        },
      ],
    },
  };
}

function memoryDeps(): HandlerDeps {
  let seq = 0;
  return {
    store: new InMemoryDraftStore(),
    now: () => new Date('2024-05-06T10:00:00.000Z'),
    newId: () => {
      seq += 1;
      return `00000000-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
    },
  };
}

async function expectError(input: unknown, deps: Partial<HandlerDeps>): Promise<PurchaseRequestError> {
  try {
    await createDraft(input, deps);
  } catch (error) {
    expect(error).toBeInstanceOf(PurchaseRequestError);
    return error as PurchaseRequestError;
  }
  throw new Error('expected createDraft to reject, but it resolved');
}

describe('purchase.request.createDraft', () => {
  it('正常路径：创建草稿并返回 completed 回执', async () => {
    const deps = memoryDeps();
    const response = await createDraft(makeRequest(), deps);

    expect(response.status).toBe('completed');
    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe(1);
    expect(response.result.draftId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('idem-purchase-request-1');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-06T10:00:00.000Z');
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: 'purchase.request.draft', objectId: response.result.draftId, version: 1 },
    ]);
    expect(deps.store instanceof InMemoryDraftStore ? deps.store.size : 0).toBe(1);
  });

  it('参数非法：payload.lines 为空数组 → VALIDATION_FAILED', async () => {
    const request = makeRequest();
    request.payload.lines = [];

    const error = await expectError(request, memoryDeps());
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.httpStatus).toBe(400);
    const issues = error.details['issues'] as Array<{ path: string; message: string }>;
    expect(issues.some((issue) => issue.path === 'payload.lines')).toBe(true);
  });

  it('参数非法：schemaVersion 错误且 site.id 非 uuid → 逐字段 issues', async () => {
    const request = makeRequest();
    request.schemaVersion = 'u21-core.0';
    request.payload.site.id = 'not-a-uuid';

    const error = await expectError(request, memoryDeps());
    expect(error.code).toBe('VALIDATION_FAILED');
    const issues = error.details['issues'] as Array<{ path: string; message: string }>;
    const paths = issues.map((issue) => issue.path);
    expect(paths).toContain('schemaVersion');
    expect(paths).toContain('payload.site.id');
  });

  it('参数非法：idempotencyKey 为空字符串 → VALIDATION_FAILED', async () => {
    const request = makeRequest();
    request.idempotencyKey = '';

    const error = await expectError(request, memoryDeps());
    expect(error.code).toBe('VALIDATION_FAILED');
    const issues = error.details['issues'] as Array<{ path: string; message: string }>;
    expect(issues.some((issue) => issue.path === 'idempotencyKey')).toBe(true);
  });

  it('重复提交：同一 idempotencyKey 重放同一回执（replayed=true，不新建草稿）', async () => {
    const deps = memoryDeps();
    const first = await createDraft(makeRequest(), deps);
    const second = await createDraft(makeRequest(), deps);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(deps.store instanceof InMemoryDraftStore ? deps.store.size : 0).toBe(1);
  });

  it('重复提交：同一 key 但 payload 不同 → IDEMPOTENCY_KEY_CONFLICT', async () => {
    const deps = memoryDeps();
    await createDraft(makeRequest(), deps);

    const conflicting = makeRequest();
    conflicting.payload.lines[0]!.quantity.value = '9.5';

    const error = await expectError(conflicting, deps);
    expect(error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(error.httpStatus).toBe(409);
  });

  it('领域守卫：quantity 必须严格大于 0 → QUANTITY_NOT_POSITIVE', async () => {
    const request = makeRequest();
    request.payload.lines[0]!.quantity.value = '0';

    const error = await expectError(request, memoryDeps());
    expect(error.code).toBe('QUANTITY_NOT_POSITIVE');
    expect(error.httpStatus).toBe(422);
  });

  it('领域守卫：clientLineKey 重复 → DUPLICATE_LINE_KEY', async () => {
    const request = makeRequest();
    request.payload.lines.push({
      clientLineKey: 'line-1',
      item: { id: ITEM_ID, expectedVersion: 7 },
      purpose: 'maintenance',
      quantity: { value: '4', uomId: UOM_ID },
    });

    const error = await expectError(request, memoryDeps());
    expect(error.code).toBe('DUPLICATE_LINE_KEY');
    expect(error.httpStatus).toBe(409);
    expect(error.details['duplicates']).toEqual(['line-1']);
  });
});
