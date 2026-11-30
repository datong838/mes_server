import { describe, expect, it } from 'vitest';
import {
  createInMemoryAuxMaterialSupplyRepo,
  postSupply,
  type AuxMaterialPostSupplyDeps,
  type AuxMaterialPostSupplyRequest,
} from './auxMaterial.postSupply.handler.js';

function makeDeps(): AuxMaterialPostSupplyDeps {
  let counter = 0;
  return {
    repo: createInMemoryAuxMaterialSupplyRepo(),
    now: () => new Date('2024-05-01T00:00:00.000Z'),
    newId: () => {
      counter += 1;
      return `sup-${counter}`;
    },
  };
}

function makeRequest(overrides: Partial<AuxMaterialPostSupplyRequest> = {}): AuxMaterialPostSupplyRequest {
  return {
    tenantId: 'tenant-1',
    materialId: 'mat-1',
    supplyOrderNo: 'SO-0001',
    quantity: 12.5,
    unit: 'KG',
    supplierId: 'sup-1',
    postedAt: '2024-04-30T10:00:00.000Z',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('auxMaterial.postSupply', () => {
  it('posts a new supply record on the happy path', async () => {
    const deps = makeDeps();
    const result = await postSupply(makeRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.status).toBe('POSTED');
    expect(result.data.supplyId).toBe('sup-1');
    expect(result.data.materialId).toBe('mat-1');
    expect(result.data.quantity).toBe(12.5);
    expect(result.data.createdAt).toBe('2024-05-01T00:00:00.000Z');
  });

  it('rejects invalid input with a typed error code', async () => {
    const deps = makeDeps();

    const notObject = await postSupply('nope', deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) {
      throw new Error('expected failure');
    }
    expect(notObject.error.code).toBe('INVALID_INPUT');

    const missing = await postSupply({ ...makeRequest(), unit: '' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      throw new Error('expected failure');
    }
    expect(missing.error.code).toBe('MISSING_FIELD');
    expect(missing.error.field).toBe('unit');

    const badQuantity = await postSupply({ ...makeRequest(), quantity: -1 }, deps);
    expect(badQuantity.ok).toBe(false);
    if (badQuantity.ok) {
      throw new Error('expected failure');
    }
    expect(badQuantity.error.code).toBe('INVALID_QUANTITY');

    const badTimestamp = await postSupply({ ...makeRequest(), postedAt: 'not-a-date' }, deps);
    expect(badTimestamp.ok).toBe(false);
    if (badTimestamp.ok) {
      throw new Error('expected failure');
    }
    expect(badTimestamp.error.code).toBe('INVALID_TIMESTAMP');
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const deps = makeDeps();
    const request = makeRequest();

    const first = await postSupply(request, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected success');
    }
    expect(first.data.status).toBe('POSTED');

    const second = await postSupply(request, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected success');
    }
    expect(second.data.status).toBe('DUPLICATE');
    expect(second.data.supplyId).toBe(first.data.supplyId);
    expect(second.data.createdAt).toBe(first.data.createdAt);
  });
});
