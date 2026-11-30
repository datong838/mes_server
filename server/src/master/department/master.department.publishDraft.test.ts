import { describe, expect, it } from 'vitest';
import {
  API_ID,
  createPublishDraftHandler,
  validatePublishDraftRequest,
  type DepartmentDraftRecord,
  type DepartmentDraftRepo,
  type PublishDraftDeps,
  type ReceiptRecord,
  type ReceiptRepo,
} from './master.department.publishDraft.handler.js';

class InMemoryDraftRepo implements DepartmentDraftRepo {
  private store = new Map<string, DepartmentDraftRecord>();

  seed(record: DepartmentDraftRecord): void {
    this.store.set(`${record.tenantId}:${record.id}`, { ...record });
  }

  async findById(tenantId: string, draftId: string): Promise<DepartmentDraftRecord | null> {
    const found = this.store.get(`${tenantId}:${draftId}`);
    return found ? { ...found } : null;
  }

  async save(record: DepartmentDraftRecord): Promise<void> {
    this.store.set(`${record.tenantId}:${record.id}`, { ...record });
  }
}

class InMemoryReceiptRepo implements ReceiptRepo {
  private store = new Map<string, ReceiptRecord>();

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReceiptRecord | null> {
    const found = this.store.get(`${tenantId}:${idempotencyKey}`);
    return found ? { ...found } : null;
  }

  async save(record: ReceiptRecord): Promise<void> {
    this.store.set(`${record.tenantId}:${record.idempotencyKey}`, { ...record });
  }
}

function buildDeps(): PublishDraftDeps {
  const draftRepo = new InMemoryDraftRepo();
  draftRepo.seed({
    id: 'draft-1',
    tenantId: 'tenant-1',
    code: 'DEPT-001',
    name: 'Engineering',
    status: 'draft',
    version: 1,
    publishedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
  });
  let seq = 0;
  return {
    draftRepo,
    receiptRepo: new InMemoryReceiptRepo(),
    clock: { now: () => new Date('2024-02-01T00:00:00.000Z') },
    idGenerator: { next: () => `receipt-${++seq}` },
  };
}

const validRequest = {
  tenantId: 'tenant-1',
  draftId: 'draft-1',
  idempotencyKey: 'idem-1',
  expectedVersion: 1,
  operatorId: 'user-1',
};

describe('master.department.publishDraft', () => {
  it('publishes a draft successfully (normal path)', async () => {
    const deps = buildDeps();
    const handler = createPublishDraftHandler(deps);
    const result = await handler(validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('published');
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.draft.status).toBe('published');
    expect(result.value.draft.version).toBe(2);
    expect(result.value.draft.publishedAt).toBe('2024-02-01T00:00:00.000Z');

    const stored = await deps.draftRepo.findById('tenant-1', 'draft-1');
    expect(stored?.status).toBe('published');
  });

  it('rejects invalid arguments', async () => {
    const handler = createPublishDraftHandler(buildDeps());

    const missingTenant = await handler({ draftId: 'draft-1', idempotencyKey: 'idem-1' });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');
      expect(missingTenant.error.details?.field).toBe('tenantId');
    }

    const badVersion = await handler({ ...validRequest, expectedVersion: -1 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
      expect(badVersion.error.details?.field).toBe('expectedVersion');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const direct = validatePublishDraftRequest({ ...validRequest, idempotencyKey: '' });
    expect(direct.ok).toBe(false);
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = buildDeps();
    const handler = createPublishDraftHandler(deps);

    const first = await handler(validRequest);
    const second = await handler(validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.resultKind).toBe('published');

    const stored = await deps.draftRepo.findById('tenant-1', 'draft-1');
    expect(stored?.version).toBe(2);

    const conflicting = await handler({ ...validRequest, draftId: 'draft-2' });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('returns NOT_FOUND for unknown draft and VERSION_CONFLICT for stale version', async () => {
    const deps = buildDeps();
    const handler = createPublishDraftHandler(deps);

    const missing = await handler({ ...validRequest, draftId: 'missing' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }

    const stale = await handler({ ...validRequest, idempotencyKey: 'idem-2', expectedVersion: 5 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('VERSION_CONFLICT');
    }

    expect(API_ID).toBe('master.department.publishDraft');
  });
});
