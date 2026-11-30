import { describe, it, expect, beforeEach } from 'vitest';
import {
  handleReverseUseCostReallocation,
  validateRequest,
  type HandlerDeps,
  type ReallocationRecord,
  type MaterialReverseUseCostReallocationRequest,
} from './material.reverseUseCostReallocation.handler.js';

class InMemoryReallocationRepo {
  private readonly rows = new Map<string, ReallocationRecord>();
  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }
  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ReallocationRecord | null> {
    return this.rows.get(this.key(tenantId, idempotencyKey)) ?? null;
  }
  async insert(record: ReallocationRecord): Promise<void> {
    const k = this.key(record.tenantId, record.idempotencyKey);
    if (this.rows.has(k)) {
      throw new Error('duplicate key');
    }
    this.rows.set(k, record);
  }
  size(): number {
    return this.rows.size;
  }
}

class InMemoryMaterialDocRepo {
  constructor(private readonly ids: Set<string>) {}
  async exists(_tenantId: string, materialDocId: string): Promise<boolean> {
    return this.ids.has(materialDocId);
  }
}

function makeDeps(overrides?: Partial<HandlerDeps>): HandlerDeps {
  let seq = 0;
  return {
    reallocationRepo: new InMemoryReallocationRepo(),
    materialDocRepo: new InMemoryMaterialDocRepo(new Set(['MD-001', 'MD-002'])),
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGenerator: { next: () => `REALLOC-${++seq}` },
    ...overrides,
  };
}

function validRequest(overrides?: Partial<MaterialReverseUseCostReallocationRequest>): MaterialReverseUseCostReallocationRequest {
  return {
    tenantId: 'T-1',
    idempotencyKey: 'IDEM-1',
    materialDocId: 'MD-001',
    reversalDocId: 'REV-001',
    costCenterId: 'CC-100',
    currency: 'CNY',
    amount: 1234.56,
    reason: 'reverse use cost reallocation',
    operatorId: 'U-9',
    occurredAt: '2024-04-30T08:00:00.000Z',
    ...overrides,
  };
}

describe('material.reverseUseCostReallocation', () => {
  let deps: HandlerDeps;

  beforeEach(() => {
    deps = makeDeps();
  });

  it('applies a valid reallocation request', async () => {
    const res = await handleReverseUseCostReallocation(validRequest(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.status).toBe('APPLIED');
    expect(res.value.reallocationId).toBe('REALLOC-1');
    expect(res.value.materialDocId).toBe('MD-001');
    expect(res.value.amount).toBe(1234.56);
    expect(res.value.appliedAt).toBe('2024-05-01T10:00:00.000Z');
  });

  it('rejects invalid arguments (negative amount)', async () => {
    const res = await handleReverseUseCostReallocation(validRequest({ amount: -5 }), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('INVALID_AMOUNT');
  });

  it('rejects missing required field', async () => {
    const raw = { ...validRequest(), tenantId: '' };
    const res = await handleReverseUseCostReallocation(raw, deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('MISSING_FIELD');
  });

  it('rejects invalid currency and invalid date', () => {
    const badCurrency = validateRequest(validRequest({ currency: 'cny' }));
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) expect(badCurrency.code).toBe('INVALID_CURRENCY');

    const badDate = validateRequest(validRequest({ occurredAt: 'not-a-date' }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.code).toBe('INVALID_DATE');
  });

  it('is idempotent for repeated identical submissions', async () => {
    const first = await handleReverseUseCostReallocation(validRequest(), deps);
    const second = await handleReverseUseCostReallocation(validRequest(), deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.status).toBe('APPLIED');
    expect(second.value.status).toBe('DUPLICATED');
    expect(second.value.reallocationId).toBe(first.value.reallocationId);
  });

  it('detects idempotency conflict with different payload', async () => {
    const first = await handleReverseUseCostReallocation(validRequest(), deps);
    expect(first.ok).toBe(true);
    const conflict = await handleReverseUseCostReallocation(validRequest({ amount: 999 }), deps);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns NOT_FOUND when material doc does not exist', async () => {
    const res = await handleReverseUseCostReallocation(validRequest({ materialDocId: 'MD-404' }), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('NOT_FOUND');
  });
});
