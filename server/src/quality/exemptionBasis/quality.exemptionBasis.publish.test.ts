import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createPublishHandler,
  type ExemptionBasisRecord,
} from './quality.exemptionBasis.publish.handler.js';

function seedDraft(): ExemptionBasisRecord[] {
  return [{ id: 'eb-001', version: 3, status: 'draft' }];
}

describe('quality.exemptionBasis.publish handler', () => {
  it('publishes a draft and returns a receipt', async () => {
    const deps = createInMemoryDeps(seedDraft());
    const handler = createPublishHandler({
      ...deps,
      now: () => new Date('2024-05-01T00:00:00.000Z'),
      newId: () => 'receipt-1',
    });

    const res = await handler({ exemptionBasisId: 'eb-001', idempotencyKey: 'idem-key-0001', version: 3 });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.receiptId).toBe('receipt-1');
    expect(res.data.exemptionBasisId).toBe('eb-001');
    expect(res.data.version).toBe(3);
    expect(res.data.publishedAt).toBe('2024-05-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const handler = createPublishHandler(createInMemoryDeps(seedDraft()));

    const missingId = await handler({ idempotencyKey: 'idem-key-0001' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.error.code).toBe('INVALID_ARGUMENT');
      expect(missingId.error.details?.field).toBe('exemptionBasisId');
    }

    const badKey = await handler({ exemptionBasisId: 'eb-001', idempotencyKey: 'short' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.error.code).toBe('INVALID_ARGUMENT');
      expect(badKey.error.details?.field).toBe('idempotencyKey');
    }

    const badVersion = await handler({ exemptionBasisId: 'eb-001', idempotencyKey: 'idem-key-0001', version: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
      expect(badVersion.error.details?.field).toBe('version');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with the same idempotencyKey', async () => {
    const deps = createInMemoryDeps(seedDraft());
    let counter = 0;
    const handler = createPublishHandler({
      ...deps,
      now: () => new Date('2024-05-01T00:00:00.000Z'),
      newId: () => `receipt-${++counter}`,
    });

    const first = await handler({ exemptionBasisId: 'eb-001', idempotencyKey: 'idem-key-0001' });
    const second = await handler({ exemptionBasisId: 'eb-001', idempotencyKey: 'idem-key-0001' });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.data.resultKind).toBe('published');
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(counter).toBe(1);
  });

  it('returns NOT_FOUND for unknown exemptionBasis and VERSION_CONFLICT for stale version', async () => {
    const handler = createPublishHandler(createInMemoryDeps(seedDraft()));

    const notFound = await handler({ exemptionBasisId: 'eb-404', idempotencyKey: 'idem-key-0002' });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const conflict = await handler({ exemptionBasisId: 'eb-001', idempotencyKey: 'idem-key-0003', version: 2 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
    }
  });
});
