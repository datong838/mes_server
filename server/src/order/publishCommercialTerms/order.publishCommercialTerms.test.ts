import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  publishCommercialTerms,
  type CommercialTermsRecord,
  type OrderRecord,
  type PublishCommercialTermsRequest,
} from './order.publishCommercialTerms.handler.js';

const ORDER: OrderRecord = { orderId: 'ord-1', tenantId: 'ten-1', status: 'confirmed' };
const TERMS: CommercialTermsRecord = {
  termsId: 'terms-1',
  orderId: 'ord-1',
  version: 1,
  status: 'draft',
  effectiveAt: '2024-02-01T00:00:00.000Z',
  publishedAt: null,
};

function baseRequest(overrides?: Partial<PublishCommercialTermsRequest>): PublishCommercialTermsRequest {
  return {
    orderId: 'ord-1',
    termsId: 'terms-1',
    version: 1,
    effectiveAt: '2024-02-01T00:00:00.000Z',
    actorId: 'user-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function makeDeps() {
  return createInMemoryDeps({
    orders: [ORDER],
    terms: [TERMS],
    now: new Date('2024-01-15T10:00:00.000Z'),
  });
}

describe('order.publishCommercialTerms', () => {
  it('publishes commercial terms on the happy path', async () => {
    const deps = makeDeps();
    const result = await publishCommercialTerms(baseRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.orderId).toBe('ord-1');
    expect(result.data.termsId).toBe('terms-1');
    expect(result.data.version).toBe(1);
    expect(result.data.status).toBe('published');
    expect(result.data.publishedAt).toBe('2024-01-15T10:00:00.000Z');
    expect(result.data.idempotencyKey).toBe('idem-1');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const result = await publishCommercialTerms(
      { orderId: '', termsId: 'terms-1', version: 0, effectiveAt: 'not-a-date', actorId: '', idempotencyKey: '' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.fields).toEqual(
      expect.arrayContaining(['orderId', 'version', 'effectiveAt', 'actorId', 'idempotencyKey']),
    );
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const first = await publishCommercialTerms(baseRequest(), deps);
    const second = await publishCommercialTerms(baseRequest(), deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = makeDeps();
    const first = await publishCommercialTerms(baseRequest(), deps);
    expect(first.ok).toBe(true);
    const conflict = await publishCommercialTerms(baseRequest({ version: 2 }), deps);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns ORDER_NOT_FOUND for unknown order', async () => {
    const deps = makeDeps();
    const result = await publishCommercialTerms(baseRequest({ orderId: 'ord-missing' }), deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('returns VERSION_CONFLICT when version does not match', async () => {
    const deps = makeDeps();
    const result = await publishCommercialTerms(baseRequest({ version: 9 }), deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('VERSION_CONFLICT');
  });
});
