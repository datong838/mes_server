import { describe, expect, it } from 'vitest';
import {
  AdjustValuationError,
  AdjustValuationService,
  createAdjustValuationHandler,
  validateAdjustValuationRequest,
  type AdjustmentRecord,
  type AdjustmentRepo,
  type AllocationRecord,
  type AllocationRepo,
} from './energy.allocation.adjustValuation.handler.js';

class InMemoryAllocationRepo implements AllocationRepo {
  private readonly store = new Map<string, AllocationRecord>();

  constructor(seed: AllocationRecord[] = []) {
    for (const record of seed) {
      this.store.set(record.allocationId, record);
    }
  }

  async findById(allocationId: string): Promise<AllocationRecord | null> {
    return this.store.get(allocationId) ?? null;
  }

  async save(record: AllocationRecord): Promise<void> {
    this.store.set(record.allocationId, record);
  }
}

class InMemoryAdjustmentRepo implements AdjustmentRepo {
  private readonly byKey = new Map<string, AdjustmentRecord>();
  public insertCount = 0;

  async findByIdempotencyKey(idempotencyKey: string): Promise<AdjustmentRecord | null> {
    return this.byKey.get(idempotencyKey) ?? null;
  }

  async insert(record: AdjustmentRecord): Promise<void> {
    this.insertCount += 1;
    this.byKey.set(record.idempotencyKey, record);
  }
}

const seedAllocation: AllocationRecord = {
  allocationId: 'alloc-001',
  valuation: 100,
  currency: 'CNY',
  version: 1,
};

function buildDeps() {
  const allocationRepo = new InMemoryAllocationRepo([seedAllocation]);
  const adjustmentRepo = new InMemoryAdjustmentRepo();
  let counter = 0;
  return {
    allocationRepo,
    adjustmentRepo,
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => `adj-${++counter}` },
  };
}

const validInput = {
  allocationId: 'alloc-001',
  valuation: 250.5,
  currency: 'CNY',
  reason: 'market price update',
  idempotencyKey: 'idem-key-0001',
  operatorId: 'user-42',
};

describe('energy.allocation.adjustValuation', () => {
  it('adjusts valuation on the happy path', async () => {
    const deps = buildDeps();
    const service = new AdjustValuationService(deps);
    const request = validateAdjustValuationRequest(validInput);
    const response = await service.adjust(request);

    expect(response.allocationId).toBe('alloc-001');
    expect(response.previousValuation).toBe(100);
    expect(response.valuation).toBe(250.5);
    expect(response.currency).toBe('CNY');
    expect(response.adjustedAt).toBe('2024-01-01T00:00:00.000Z');

    const updated = await deps.allocationRepo.findById('alloc-001');
    expect(updated?.valuation).toBe(250.5);
    expect(updated?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createAdjustValuationHandler(buildDeps());

    const badNumber = await handler.handle({ ...validInput, valuation: 'not-a-number' });
    expect(badNumber.status).toBe(400);
    expect(badNumber.body).toMatchObject({ code: 'INVALID_ARGUMENT' });

    const badCurrency = await handler.handle({ ...validInput, currency: 'cny' });
    expect(badCurrency.status).toBe(400);
    expect(badCurrency.body).toMatchObject({ code: 'INVALID_ARGUMENT' });

    const missingKey = await handler.handle({ ...validInput, idempotencyKey: '' });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body).toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(() => validateAdjustValuationRequest(null)).toThrow(AdjustValuationError);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = buildDeps();
    const handler = createAdjustValuationHandler(deps);

    const first = await handler.handle(validInput);
    const second = await handler.handle(validInput);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(deps.adjustmentRepo.insertCount).toBe(1);

    const conflicting = await handler.handle({ ...validInput, valuation: 999 });
    expect(conflicting.status).toBe(409);
    expect(conflicting.body).toMatchObject({ code: 'IDEMPOTENT_REPLAY' });
  });

  it('returns ALLOCATION_NOT_FOUND for unknown allocation', async () => {
    const handler = createAdjustValuationHandler(buildDeps());
    const result = await handler.handle({ ...validInput, allocationId: 'alloc-missing' });
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: 'ALLOCATION_NOT_FOUND' });
  });
});
