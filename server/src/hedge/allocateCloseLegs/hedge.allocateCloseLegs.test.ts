import { describe, expect, it } from 'vitest';
import {
  allocateCloseLegs,
  createInMemoryHedgeRepo,
  isHedgeError,
  type CloseLegRecord,
  type HandlerDeps,
} from './hedge.allocateCloseLegs.handler.js';

function makeDeps(seed: CloseLegRecord[] = []): HandlerDeps {
  let counter = 0;
  return {
    repo: createInMemoryHedgeRepo(seed),
    newId: () => `alloc-${++counter}`,
  };
}

const seedLegs: CloseLegRecord[] = [
  { closeLegId: 'leg-1', hedgeId: 'hedge-1', qty: 10, status: 'OPEN' },
  { closeLegId: 'leg-2', hedgeId: 'hedge-1', qty: 5, status: 'OPEN' },
];

describe('hedge.allocateCloseLegs', () => {
  it('allocates open close legs for a hedge (happy path)', async () => {
    const deps = makeDeps(seedLegs);
    const result = await allocateCloseLegs(deps, {
      hedgeId: 'hedge-1',
      closeLegIds: ['leg-1', 'leg-2'],
      idempotencyKey: 'idem-1',
      operatorId: 'op-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.hedgeId).toBe('hedge-1');
    expect(result.value.replayed).toBe(false);
    expect(result.value.allocations).toHaveLength(2);
    expect(result.value.allocations[0]?.closeLegId).toBe('leg-1');
    expect(result.value.allocations[0]?.allocatedQty).toBe(10);
    expect(result.value.allocations[1]?.allocatedQty).toBe(5);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps(seedLegs);
    const missingHedge = await allocateCloseLegs(deps, {
      closeLegIds: ['leg-1'],
      idempotencyKey: 'idem-x',
    });
    expect(missingHedge.ok).toBe(false);
    if (!missingHedge.ok) {
      expect(missingHedge.error.code).toBe('INVALID_ARGUMENT');
    }

    const emptyLegs = await allocateCloseLegs(deps, {
      hedgeId: 'hedge-1',
      closeLegIds: [],
      idempotencyKey: 'idem-y',
    });
    expect(emptyLegs.ok).toBe(false);
    if (!emptyLegs.ok) {
      expect(emptyLegs.error.code).toBe('INVALID_ARGUMENT');
    }

    const dupLegs = await allocateCloseLegs(deps, {
      hedgeId: 'hedge-1',
      closeLegIds: ['leg-1', 'leg-1'],
      idempotencyKey: 'idem-z',
    });
    expect(dupLegs.ok).toBe(false);
    if (!dupLegs.ok) {
      expect(dupLegs.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await allocateCloseLegs(deps, 'not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(isHedgeError(notObject.error)).toBe(true);
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same idempotencyKey', async () => {
    const deps = makeDeps(seedLegs);
    const payload = {
      hedgeId: 'hedge-1',
      closeLegIds: ['leg-1'],
      idempotencyKey: 'idem-repeat',
    };
    const first = await allocateCloseLegs(deps, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.replayed).toBe(false);

    const second = await allocateCloseLegs(deps, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.replayed).toBe(true);
    expect(second.value.allocations).toHaveLength(1);
    expect(second.value.allocations[0]?.allocationId).toBe(first.value.allocations[0]?.allocationId);
  });

  it('returns NOT_FOUND for unknown close leg and CONFLICT for wrong hedge', async () => {
    const deps = makeDeps(seedLegs);
    const missing = await allocateCloseLegs(deps, {
      hedgeId: 'hedge-1',
      closeLegIds: ['leg-unknown'],
      idempotencyKey: 'idem-nf',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }

    const wrongHedge = await allocateCloseLegs(deps, {
      hedgeId: 'hedge-2',
      closeLegIds: ['leg-1'],
      idempotencyKey: 'idem-conflict',
    });
    expect(wrongHedge.ok).toBe(false);
    if (!wrongHedge.ok) {
      expect(wrongHedge.error.code).toBe('CONFLICT');
    }
  });
});
