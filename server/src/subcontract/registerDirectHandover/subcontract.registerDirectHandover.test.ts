import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  registerDirectHandover,
  validateRequest,
  type HandlerDeps,
  type RegisterDirectHandoverRequest,
} from './subcontract.registerDirectHandover.handler.js';

const SUBCONTRACT_ID = 'sc-0001';

function baseRequest(overrides: Partial<RegisterDirectHandoverRequest> = {}): RegisterDirectHandoverRequest {
  return {
    subcontractId: SUBCONTRACT_ID,
    handoverNo: 'HO-2024-0001',
    handoverMode: 'DIRECT',
    fromPartyId: 'party-a',
    toPartyId: 'party-b',
    handoverAt: '2024-05-01T08:30:00.000Z',
    quantity: 12.5,
    unit: 'TON',
    operatorId: 'user-42',
    remark: 'direct handover at gate 3',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

function makeDeps(): HandlerDeps {
  return createInMemoryDeps({
    subcontractIds: [SUBCONTRACT_ID],
    now: new Date('2024-05-01T09:00:00.000Z'),
  });
}

describe('subcontract.registerDirectHandover', () => {
  it('registers a direct handover on the happy path', async () => {
    const deps = makeDeps();
    const result = await registerDirectHandover(baseRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.status).toBe('REGISTERED');
    expect(result.data.subcontractId).toBe(SUBCONTRACT_ID);
    expect(result.data.handoverNo).toBe('HO-2024-0001');
    expect(result.data.registeredAt).toBe('2024-05-01T09:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.handoverId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    const badQuantity = await registerDirectHandover(baseRequest({ quantity: -1 }), deps);
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) {
      expect(badQuantity.error.code).toBe('INVALID_ARGUMENT');
    }

    const badMode = await registerDirectHandover(
      baseRequest({ handoverMode: 'TELEPORT' as unknown as 'DIRECT' }),
      deps,
    );
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) {
      expect(badMode.error.code).toBe('INVALID_ARGUMENT');
    }

    const sameParty = await registerDirectHandover(baseRequest({ toPartyId: 'party-a' }), deps);
    expect(sameParty.ok).toBe(false);

    const notObject = await registerDirectHandover('nope', deps);
    expect(notObject.ok).toBe(false);

    const missingKey = await registerDirectHandover(
      baseRequest({ idempotencyKey: '' }),
      deps,
    );
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('MISSING_IDEMPOTENCY_KEY');
    }
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', async () => {
    const deps = makeDeps();
    const req = baseRequest();

    const first = await registerDirectHandover(req, deps);
    const second = await registerDirectHandover(req, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.data.handoverId).toBe(first.data.handoverId);
    expect(second.data.idempotentReplay).toBe(true);
    expect(first.data.idempotentReplay).toBe(false);
  });

  it('returns SUBCONTRACT_NOT_FOUND when subcontract does not exist', async () => {
    const deps = makeDeps();
    const result = await registerDirectHandover(baseRequest({ subcontractId: 'sc-missing' }), deps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('SUBCONTRACT_NOT_FOUND');
    }
  });

  it('returns HANDOVER_NO_CONFLICT for a different idempotencyKey with same handoverNo', async () => {
    const deps = makeDeps();
    const first = await registerDirectHandover(baseRequest(), deps);
    expect(first.ok).toBe(true);

    const conflict = await registerDirectHandover(
      baseRequest({ idempotencyKey: 'idem-key-0002' }),
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('HANDOVER_NO_CONFLICT');
    }
  });

  it('validateRequest accepts a well-formed payload and normalizes handoverNo', () => {
    const validated = validateRequest(baseRequest({ handoverNo: '  HO-2024-0009  ' }));
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.data.handoverNo).toBe('HO-2024-0009');
    }
  });
});
