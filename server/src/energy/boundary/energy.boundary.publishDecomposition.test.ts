import { describe, expect, it } from 'vitest';
import {
  createInMemoryDecompositionRepo,
  isHandlerError,
  publishDecomposition,
  type DecompositionRecord,
  type HandlerDeps,
} from './energy.boundary.publishDecomposition.handler.js';

const FIXED_NOW = new Date('2024-06-01T00:00:00.000Z');

function makeDeps(seed: ReadonlyArray<DecompositionRecord> = []): HandlerDeps {
  return {
    repo: createInMemoryDecompositionRepo(seed),
    now: () => FIXED_NOW,
    newId: () => 'generated-key-1',
  };
}

function draftRecord(overrides: Partial<DecompositionRecord> = {}): DecompositionRecord {
  return {
    decompositionId: 'dec-1',
    tenantId: 'tenant-1',
    period: '2024-06',
    status: 'draft',
    items: [
      { itemId: 'i-1', energyType: 'electricity', amount: 100, unit: 'kWh' },
      { itemId: 'i-2', energyType: 'gas', amount: 50, unit: 'm3' },
    ],
    publishedAt: null,
    idempotencyKey: null,
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    decompositionId: 'dec-1',
    tenantId: 'tenant-1',
    period: '2024-06',
    items: [
      { itemId: 'i-1', energyType: 'electricity', amount: 100, unit: 'kWh' },
      { itemId: 'i-2', energyType: 'gas', amount: 50, unit: 'm3' },
    ],
    ...overrides,
  };
}

describe('energy.boundary.publishDecomposition', () => {
  it('publishes a draft decomposition (happy path)', async () => {
    const deps = makeDeps([draftRecord()]);
    const result = await publishDecomposition(deps, validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.decompositionId).toBe('dec-1');
    expect(result.value.status).toBe('published');
    expect(result.value.publishedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.itemCount).toBe(2);
    expect(result.value.totalAmount).toBe(150);
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps([draftRecord()]);

    const notObject = await publishDecomposition(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badPeriod = await publishDecomposition(deps, validRequest({ period: '2024-13' }));
    expect(badPeriod.ok).toBe(false);
    if (!badPeriod.ok) {
      expect(badPeriod.error.code).toBe('INVALID_ARGUMENT');
    }

    const emptyItems = await publishDecomposition(deps, validRequest({ items: [] }));
    expect(emptyItems.ok).toBe(false);
    if (!emptyItems.ok) {
      expect(emptyItems.error.code).toBe('INVALID_ARGUMENT');
    }

    const badItem = await publishDecomposition(
      deps,
      validRequest({ items: [{ itemId: 'i-1', energyType: 'electricity', amount: -5, unit: 'kWh' }] }),
    );
    expect(badItem.ok).toBe(false);
    if (!badItem.ok) {
      expect(badItem.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('returns NOT_FOUND when decomposition does not exist', async () => {
    const deps = makeDeps([]);
    const result = await publishDecomposition(deps, validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('is idempotent on repeated submission with the same idempotencyKey', async () => {
    const deps = makeDeps([draftRecord()]);
    const req = validRequest({ idempotencyKey: 'idem-1' });

    const first = await publishDecomposition(deps, req);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.idempotentReplay).toBe(false);

    const second = await publishDecomposition(deps, req);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.publishedAt).toBe(first.value.publishedAt);
    expect(second.value.status).toBe('published');
  });

  it('rejects republishing an already published decomposition without matching key', async () => {
    const deps = makeDeps([
      draftRecord({
        status: 'published',
        publishedAt: FIXED_NOW.toISOString(),
        idempotencyKey: 'other-key',
      }),
    ]);
    const result = await publishDecomposition(deps, validRequest({ idempotencyKey: 'idem-2' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ALREADY_PUBLISHED');
    }
  });

  it('detects handler error shape via generic type guard', () => {
    const deps = makeDeps([]);
    const sample: unknown = { code: 'NOT_FOUND', message: 'x' };
    expect(isHandlerError(sample)).toBe(true);
    expect(isHandlerError({ foo: 1 })).toBe(false);
    expect(deps.repo).toBeDefined();
  });
});
