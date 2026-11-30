import { describe, expect, it } from 'vitest';

import {
  CorrectReportError,
  correctReport,
  createInMemoryDeps,
  validateCorrectReportRequest,
  type CorrectReportDeps,
  type InMemoryStore,
  type ProductionReportRecord,
} from './production.correctReport.handler.js';

function seedStore(): InMemoryStore {
  const report: ProductionReportRecord = {
    reportId: 'rpt-1',
    tenantId: 'tenant-a',
    quantity: 100,
    status: 'draft',
    version: 1,
  };
  const store: InMemoryStore = { reports: new Map(), corrections: new Map() };
  store.reports.set('tenant-a:rpt-1', report);
  return store;
}

function buildDeps(store: InMemoryStore): CorrectReportDeps {
  const deps = createInMemoryDeps(store);
  let counter = 0;
  return {
    reportRepo: deps.reportRepo,
    correctionRepo: deps.correctionRepo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `corr-${++counter}`,
  };
}

const validRequest = {
  tenantId: 'tenant-a',
  reportId: 'rpt-1',
  action: 'submit' as const,
  reason: 'fix quantity typo',
  correctedQuantity: 95,
  idempotencyKey: 'idem-1',
  operatorId: 'user-1',
};

describe('production.correctReport', () => {
  it('applies a correction on the happy path', async () => {
    const store = seedStore();
    const deps = buildDeps(store);

    const res = await correctReport(deps, validRequest);

    expect(res.status).toBe('applied');
    expect(res.correctionId).toBe('corr-1');
    expect(res.reportId).toBe('rpt-1');
    expect(res.correctedQuantity).toBe(95);
    expect(res.createdAt).toBe('2024-01-01T00:00:00.000Z');

    const updated = store.reports.get('tenant-a:rpt-1');
    expect(updated?.status).toBe('submitted');
    expect(updated?.quantity).toBe(95);
    expect(updated?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = buildDeps(seedStore());

    await expect(
      correctReport(deps, { ...validRequest, action: 'explode' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      correctReport(deps, { ...validRequest, correctedQuantity: -5 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      correctReport(deps, { ...validRequest, idempotencyKey: '' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(() => validateCorrectReportRequest(null)).toThrow(CorrectReportError);
  });

  it('replays the same idempotency key without duplicating the correction', async () => {
    const store = seedStore();
    const deps = buildDeps(store);

    const first = await correctReport(deps, validRequest);
    const second = await correctReport(deps, validRequest);

    expect(first.status).toBe('applied');
    expect(second.status).toBe('replayed');
    expect(second.correctionId).toBe(first.correctionId);
    expect(store.corrections.size).toBe(1);
    expect(store.reports.get('tenant-a:rpt-1')?.version).toBe(2);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = buildDeps(seedStore());

    await correctReport(deps, validRequest);

    await expect(
      correctReport(deps, { ...validRequest, operatorId: 'user-2' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('returns NOT_FOUND for unknown report and CONFLICT for illegal transition', async () => {
    const deps = buildDeps(seedStore());

    await expect(
      correctReport(deps, { ...validRequest, reportId: 'missing' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      correctReport(deps, { ...validRequest, action: 'approve' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
