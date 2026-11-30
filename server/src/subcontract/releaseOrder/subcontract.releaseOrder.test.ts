import { describe, expect, it } from 'vitest';
import {
  handleReleaseOrder,
  validateReleaseOrderRequest,
  type ReleaseOrderDeps,
  type ReleaseOrderRecord,
  type ReleaseOrderRepo,
  type SubcontractRepo,
} from './subcontract.releaseOrder.handler.js';

class InMemorySubcontractRepo implements SubcontractRepo {
  private readonly ids: Set<string>;
  constructor(ids: string[]) {
    this.ids = new Set(ids);
  }
  async exists(subcontractId: string): Promise<boolean> {
    return this.ids.has(subcontractId);
  }
}

class InMemoryReleaseOrderRepo implements ReleaseOrderRepo {
  private readonly byKey = new Map<string, ReleaseOrderRecord>();
  public insertCalls = 0;
  async findByIdempotencyKey(idempotencyKey: string): Promise<ReleaseOrderRecord | null> {
    return this.byKey.get(idempotencyKey) ?? null;
  }
  async insert(record: ReleaseOrderRecord): Promise<ReleaseOrderRecord> {
    this.insertCalls += 1;
    const existing = this.byKey.get(record.idempotencyKey);
    if (existing !== undefined) {
      return existing;
    }
    this.byKey.set(record.idempotencyKey, record);
    return record;
  }
}

function buildDeps(): { deps: ReleaseOrderDeps; releaseRepo: InMemoryReleaseOrderRepo } {
  const releaseRepo = new InMemoryReleaseOrderRepo();
  const deps: ReleaseOrderDeps = {
    subcontractRepo: new InMemorySubcontractRepo(['SC-1001']),
    releaseOrderRepo: releaseRepo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => 'rel-0001',
  };
  return { deps, releaseRepo };
}

const validPayload = {
  subcontractId: 'SC-1001',
  orderNo: 'PO-2024-001',
  quantity: 12.5,
  idempotencyKey: 'idem-key-0001',
};

describe('subcontract.releaseOrder handler', () => {
  it('releases an order on the happy path', async () => {
    const { deps, releaseRepo } = buildDeps();
    const result = await handleReleaseOrder({ deps }, validPayload);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      id: 'rel-0001',
      subcontractId: 'SC-1001',
      orderNo: 'PO-2024-001',
      quantity: 12.5,
      status: 'RELEASED',
      releasedAt: '2024-01-01T00:00:00.000Z',
      idempotentReplay: false,
    });
    expect(releaseRepo.insertCalls).toBe(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { deps } = buildDeps();
    const badQuantity = await handleReleaseOrder({ deps }, { ...validPayload, quantity: -1 });
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) {
      expect(badQuantity.error.code).toBe('INVALID_ARGUMENT');
      expect(badQuantity.error.details).toEqual({ field: 'quantity' });
    }

    const missingKey = await handleReleaseOrder({ deps }, { ...validPayload, idempotencyKey: 'short' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
      expect(missingKey.error.details).toEqual({ field: 'idempotencyKey' });
    }

    const notObject = validateReleaseOrderRequest(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const { deps, releaseRepo } = buildDeps();
    const first = await handleReleaseOrder({ deps }, validPayload);
    const second = await handleReleaseOrder({ deps }, validPayload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.id).toBe(first.value.id);
    expect(second.value.idempotentReplay).toBe(true);
    expect(releaseRepo.insertCalls).toBe(1);
  });

  it('returns SUBCONTRACT_NOT_FOUND for unknown subcontract', async () => {
    const { deps } = buildDeps();
    const result = await handleReleaseOrder({ deps }, { ...validPayload, subcontractId: 'SC-9999' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('SUBCONTRACT_NOT_FOUND');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused with different payload', async () => {
    const { deps } = buildDeps();
    const first = await handleReleaseOrder({ deps }, validPayload);
    expect(first.ok).toBe(true);
    const conflict = await handleReleaseOrder({ deps }, { ...validPayload, quantity: 99 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
