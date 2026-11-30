import { describe, expect, it } from 'vitest';
import {
  createImpactPreviewHandler,
  type ExemptionBasisRecord,
  type ImpactPreviewResponse,
  type HandlerDeps,
} from './quality.exemptionBasis.impactPreview.handler.js';

function makeDeps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  const record: ExemptionBasisRecord = {
    id: 'eb-1',
    code: 'EB-001',
    status: 'active',
    affectedEntityTypes: ['inspection', 'batch'],
  };

  const store = new Map<string, ImpactPreviewResponse>();

  return {
    repo: {
      async findById(id: string) {
        return id === record.id ? record : null;
      },
      async listAffectedEntities(_id: string, entityTypes: string[]) {
        return entityTypes.map((entityType, index) => ({
          entityType,
          entityId: `${entityType}-${index + 1}`,
        }));
      },
    },
    idempotency: {
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async set(key: string, value: ImpactPreviewResponse) {
        store.set(key, value);
      },
    },
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => 'receipt-fixed',
    ...overrides,
  };
}

describe('quality.exemptionBasis.impactPreview handler', () => {
  it('returns impact preview for a valid request', async () => {
    const handler = createImpactPreviewHandler(makeDeps());
    const result = await handler({ exemptionBasisId: 'eb-1' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('impactPreview');
    expect(result.data.exemptionBasisId).toBe('eb-1');
    expect(result.data.totalAffected).toBe(2);
    expect(result.data.items).toHaveLength(2);
    expect(result.data.items[0]?.impactLevel).toBe('high');
    expect(result.data.receiptId).toBe('receipt-fixed');
    expect(result.data.generatedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const handler = createImpactPreviewHandler(makeDeps());

    const nullResult = await handler(null);
    expect(nullResult.ok).toBe(false);
    if (!nullResult.ok) expect(nullResult.code).toBe('INVALID_ARGUMENT');

    const emptyId = await handler({ exemptionBasisId: '   ' });
    expect(emptyId.ok).toBe(false);
    if (!emptyId.ok) expect(emptyId.code).toBe('INVALID_ARGUMENT');

    const badChangeSet = await handler({ exemptionBasisId: 'eb-1', changeSet: [1, 2] });
    expect(badChangeSet.ok).toBe(false);
    if (!badChangeSet.ok) expect(badChangeSet.code).toBe('INVALID_ARGUMENT');
  });

  it('returns NOT_FOUND for unknown exemption basis', async () => {
    const handler = createImpactPreviewHandler(makeDeps());
    const result = await handler({ exemptionBasisId: 'missing' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_FOUND');
  });

  it('is idempotent for repeated submissions with same key', async () => {
    let calls = 0;
    const deps = makeDeps({
      newId: () => {
        calls += 1;
        return `receipt-${calls}`;
      },
    });
    const handler = createImpactPreviewHandler(deps);

    const first = await handler({ exemptionBasisId: 'eb-1', idempotencyKey: 'idem-1' });
    const second = await handler({ exemptionBasisId: 'eb-1', idempotencyKey: 'idem-1' });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.idempotencyKey).toBe('idem-1');
    expect(calls).toBe(1);
  });
});
