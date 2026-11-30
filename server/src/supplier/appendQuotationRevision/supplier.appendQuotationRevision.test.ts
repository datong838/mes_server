import { describe, expect, it } from 'vitest';
import {
  appendQuotationRevision,
  computeTotal,
  createInMemoryQuotationRepo,
  isSupplierError,
  validateRequest,
  type AppendQuotationRevisionRequest,
  type HandlerDeps,
  type QuotationRepo,
} from './supplier.appendQuotationRevision.handler.js';

function makeRepo(): QuotationRepo {
  const quotations = new Map<string, { supplierId: string; quotationId: string }>();
  const revisions = new Map<string, { revisionId: string }>();
  const byKey = new Map<string, string>();
  const repo: QuotationRepo = {
    async findQuotation(supplierId, quotationId) {
      return quotations.get(`${supplierId}::${quotationId}`) ?? null;
    },
    async findRevisionByKey(idempotencyKey) {
      const id = byKey.get(idempotencyKey);
      if (id === undefined) {
        return null;
      }
      const rec = revisions.get(id);
      if (rec === undefined) {
        return null;
      }
      return {
        revisionId: rec.revisionId,
        supplierId: 'SUP-1',
        quotationId: 'QUO-1',
        revisionNo: 1,
        reason: 'seed',
        lines: [],
        totalAmount: 0,
        createdAt: '2024-01-01T00:00:00.000Z',
      };
    },
    async insertRevision(record, idempotencyKey) {
      revisions.set(record.revisionId, { revisionId: record.revisionId });
      byKey.set(idempotencyKey, record.revisionId);
    },
  };
  quotations.set('SUP-1::QUO-1', { supplierId: 'SUP-1', quotationId: 'QUO-1' });
  return repo;
}

function baseRequest(): AppendQuotationRevisionRequest {
  return {
    supplierId: 'SUP-1',
    quotationId: 'QUO-1',
    revisionNo: 2,
    reason: 'price adjustment',
    idempotencyKey: 'idem-001',
    lines: [
      { lineNo: 1, itemCode: 'ITEM-A', quantity: 2, unitPrice: 10.5, currency: 'CNY' },
      { lineNo: 2, itemCode: 'ITEM-B', quantity: 1, unitPrice: 4.25, currency: 'CNY' },
    ],
  };
}

function makeDeps(repo: QuotationRepo): HandlerDeps {
  let counter = 0;
  return {
    repo,
    newId: () => {
      counter += 1;
      return `REV-${counter}`;
    },
    now: () => new Date('2024-05-01T10:00:00.000Z'),
  };
}

describe('supplier.appendQuotationRevision', () => {
  it('appends a revision on the happy path', async () => {
    const repo = makeRepo();
    const result = await appendQuotationRevision(baseRequest(), makeDeps(repo));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.revisionId).toBe('REV-1');
    expect(result.value.revisionNo).toBe(2);
    expect(result.value.totalAmount).toBe(25.25);
    expect(result.value.duplicated).toBe(false);
    expect(result.value.createdAt).toBe('2024-05-01T10:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const repo = makeRepo();
    const bad = { ...baseRequest(), lines: [] };
    const result = await appendQuotationRevision(bad, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');

    const missing = validateRequest({ supplierId: 'SUP-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badLine = validateRequest({
      ...baseRequest(),
      lines: [{ lineNo: 0, itemCode: '', quantity: -1, unitPrice: -2, currency: '' }],
    });
    expect(badLine.ok).toBe(false);
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = makeRepo();
    const deps = makeDeps(repo);
    const first = await appendQuotationRevision(baseRequest(), deps);
    const second = await appendQuotationRevision(baseRequest(), deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.value.duplicated).toBe(true);
    expect(second.value.revisionId).toBe(first.value.revisionId);
  });

  it('returns NOT_FOUND when quotation does not exist', async () => {
    const repo = makeRepo();
    const req = { ...baseRequest(), quotationId: 'QUO-MISSING' };
    const result = await appendQuotationRevision(req, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('computes totals and guards errors', () => {
    expect(computeTotal([])).toBe(0);
    expect(
      computeTotal([{ lineNo: 1, itemCode: 'X', quantity: 3, unitPrice: 1.115, currency: 'CNY' }]),
    ).toBe(3.35);
    expect(isSupplierError({ code: 'CONFLICT', message: 'x' })).toBe(true);
    expect(isSupplierError({ foo: 1 })).toBe(false);
    const repo = createInMemoryQuotationRepo();
    expect(repo).toBeDefined();
  });
});
