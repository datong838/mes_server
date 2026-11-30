import { describe, expect, it, beforeEach } from 'vitest';
import {
  ApproveCountHandler,
  InMemoryInventoryRepo,
  createApproveCountHandler,
  newIdempotencyKey,
  validateApproveCountRequest,
  type CountRecord,
} from './inventory.approveCount.handler.js';

const TENANT = 'tenant-1';
const WAREHOUSE = 'wh-1';
const COUNT_ID = 'count-1';

function submittedCount(): CountRecord {
  return {
    countId: COUNT_ID,
    tenantId: TENANT,
    warehouseId: WAREHOUSE,
    status: 'SUBMITTED',
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: TENANT,
    warehouseId: WAREHOUSE,
    countId: COUNT_ID,
    approvedBy: 'user-42',
    idempotencyKey: newIdempotencyKey(),
    ...overrides,
  };
}

describe('inventory.approveCount handler', () => {
  let repo: InMemoryInventoryRepo;
  let handler: ApproveCountHandler;

  beforeEach(async () => {
    repo = new InMemoryInventoryRepo();
    handler = createApproveCountHandler(repo);
    await repo.saveCount(submittedCount());
  });

  it('approves a submitted count (happy path)', async () => {
    const result = await handler.handle(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('APPROVED');
    expect(result.data.countId).toBe(COUNT_ID);
    expect(result.data.approvedBy).toBe('user-42');
    expect(typeof result.data.approvedAt).toBe('string');

    const stored = await repo.findCount(TENANT, WAREHOUSE, COUNT_ID);
    expect(stored?.status).toBe('APPROVED');
    expect(stored?.approvedBy).toBe('user-42');
  });

  it('rejects invalid arguments', async () => {
    const missing = await handler.handle({ tenantId: TENANT });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');

    const badRemark = await handler.handle(validRequest({ remark: 123 }));
    expect(badRemark.ok).toBe(false);
    if (!badRemark.ok) expect(badRemark.code).toBe('INVALID_ARGUMENT');

    const validated = validateApproveCountRequest(validRequest());
    expect(validated.ok).toBe(true);
  });

  it('is idempotent on duplicate submission', async () => {
    const req = validRequest();
    const first = await handler.handle(req);
    const second = await handler.handle(req);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
  });

  it('returns NOT_FOUND for unknown count', async () => {
    const result = await handler.handle(validRequest({ countId: 'missing' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_FOUND');
  });

  it('returns CONFLICT for draft count', async () => {
    await repo.saveCount({ ...submittedCount(), status: 'DRAFT' });
    const result = await handler.handle(validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('CONFLICT');
  });

  it('returns IDEMPOTENCY_MISMATCH when key reused for another count', async () => {
    const key = newIdempotencyKey();
    const first = await handler.handle(validRequest({ idempotencyKey: key }));
    expect(first.ok).toBe(true);

    await repo.saveCount({
      countId: 'count-2',
      tenantId: TENANT,
      warehouseId: WAREHOUSE,
      status: 'SUBMITTED',
    });
    const second = await handler.handle(validRequest({ idempotencyKey: key, countId: 'count-2' }));
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('IDEMPOTENCY_MISMATCH');
  });
});
