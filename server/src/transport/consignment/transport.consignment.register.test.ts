import { describe, expect, it } from 'vitest';
import {
  createInMemoryConsignmentRepo,
  registerConsignment,
  type ConsignmentRegisterRequest,
  type HandlerDeps,
} from './transport.consignment.register.handler.js';

function baseRequest(overrides: Partial<ConsignmentRegisterRequest> = {}): ConsignmentRegisterRequest {
  return {
    consignmentNo: 'CNS-2024-0001',
    carrierCode: 'SF_EXPRESS',
    originCode: 'SHA',
    destinationCode: 'PEK',
    cargoName: 'electronics',
    weightKg: 12.5,
    volumeM3: 0.4,
    pieces: 3,
    shipperName: 'Acme Ltd',
    consigneeName: 'Beta Corp',
    requestedPickupAt: '2024-06-01T08:00:00.000Z',
    remark: 'handle with care',
    ...overrides,
  };
}

function makeDeps(): HandlerDeps {
  let seq = 0;
  return {
    repo: createInMemoryConsignmentRepo(),
    newId: () => `id-${++seq}`,
    now: () => new Date('2024-05-30T00:00:00.000Z'),
  };
}

describe('transport.consignment.register', () => {
  it('registers a valid consignment (happy path)', async () => {
    const deps = makeDeps();
    const result = await registerConsignment(baseRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.id).toBe('id-1');
    expect(result.data.consignmentNo).toBe('CNS-2024-0001');
    expect(result.data.status).toBe('registered');
    expect(result.data.createdAt).toBe('2024-05-30T00:00:00.000Z');
    expect(result.data.idempotent).toBe(false);

    const stored = await deps.repo.findByConsignmentNo('CNS-2024-0001');
    expect(stored).not.toBeNull();
    expect(stored?.pieces).toBe(3);
    expect(stored?.volumeM3).toBe(0.4);
  });

  it('rejects invalid payload with field-level error codes', async () => {
    const deps = makeDeps();
    const result = await registerConsignment(
      baseRequest({ consignmentNo: 'bad no!', weightKg: -1, pieces: 0 }),
      deps,
    );

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('MISSING_FIELD');
    expect(result.error.details?.consignmentNo).toBeDefined();
    expect(result.error.details?.weightKg).toBeDefined();
    expect(result.error.details?.pieces).toBeDefined();

    const stored = await deps.repo.findByConsignmentNo('bad no!');
    expect(stored).toBeNull();
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = makeDeps();
    const first = await registerConsignment(baseRequest(), deps);
    const second = await registerConsignment(baseRequest(), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected both successes');
    }
    expect(second.data.idempotent).toBe(true);
    expect(second.data.id).toBe(first.data.id);
    expect(second.data.consignmentNo).toBe(first.data.consignmentNo);
  });

  it('rejects non-object input', async () => {
    const deps = makeDeps();
    const result = await registerConsignment(
      null as unknown as ConsignmentRegisterRequest,
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });
});
