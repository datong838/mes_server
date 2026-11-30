import { describe, expect, it } from 'vitest';
import {
  createInMemoryAutomatedReportRepo,
  isHandlerError,
  submitAutomatedReport,
  validateSubmitAutomatedReportRequest,
  type SubmitAutomatedReportDeps,
} from './production.submitAutomatedReport.handler.js';

function makeDeps(): SubmitAutomatedReportDeps {
  let counter = 0;
  return {
    repo: createInMemoryAutomatedReportRepo(),
    newId: () => `sub-${++counter}`,
    now: () => new Date('2024-05-01T10:00:00.000Z'),
  };
}

function validBody(): Record<string, unknown> {
  return {
    reportId: 'rpt-001',
    lineId: 'line-A',
    stationId: 'st-01',
    productCode: 'PC-900',
    producedQty: 100,
    defectQty: 3,
    reportedAt: '2024-05-01T09:59:00.000Z',
    source: 'plc-gateway',
    payload: { batch: 'B1' },
  };
}

describe('production.submitAutomatedReport', () => {
  it('accepts a valid automated report', async () => {
    const deps = makeDeps();
    const result = await submitAutomatedReport(deps, validBody());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected ok result');
    }
    expect(result.value.status).toBe('accepted');
    expect(result.value.reportId).toBe('rpt-001');
    expect(result.value.submissionId).toBe('sub-1');
    expect(result.value.acceptedAt).toBe('2024-05-01T10:00:00.000Z');
  });

  it('rejects invalid parameters with a typed error code', async () => {
    const deps = makeDeps();
    const bad = validBody();
    bad['producedQty'] = -5;
    const result = await submitAutomatedReport(deps, bad);
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected error result');
    }
    expect(isHandlerError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_QUANTITY');

    const missing = validBody();
    delete missing['lineId'];
    const missingResult = await submitAutomatedReport(deps, missing);
    expect(missingResult.ok).toBe(false);
    if (missingResult.ok) {
      throw new Error('expected error result');
    }
    expect(missingResult.error.code).toBe('MISSING_FIELD');

    const badTs = validBody();
    badTs['reportedAt'] = 'not-a-date';
    const tsResult = await submitAutomatedReport(deps, badTs);
    expect(tsResult.ok).toBe(false);
    if (tsResult.ok) {
      throw new Error('expected error result');
    }
    expect(tsResult.error.code).toBe('INVALID_TIMESTAMP');
  });

  it('is idempotent on duplicate reportId submissions', async () => {
    const deps = makeDeps();
    const first = await submitAutomatedReport(deps, validBody());
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected ok result');
    }
    const second = await submitAutomatedReport(deps, validBody());
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected ok result');
    }
    expect(second.value.status).toBe('duplicate');
    expect(second.value.submissionId).toBe(first.value.submissionId);
    expect(second.value.acceptedAt).toBe(first.value.acceptedAt);
  });

  it('validates request shape directly', () => {
    const invalid = validateSubmitAutomatedReportRequest(null);
    expect(invalid.ok).toBe(false);
    if (invalid.ok) {
      throw new Error('expected error result');
    }
    expect(invalid.error.code).toBe('INVALID_ARGUMENT');

    const ok = validateSubmitAutomatedReportRequest(validBody());
    expect(ok.ok).toBe(true);
    if (!ok.ok) {
      throw new Error('expected ok result');
    }
    expect(ok.value.producedQty).toBe(100);
    expect(ok.value.payload).toEqual({ batch: 'B1' });
  });
});
