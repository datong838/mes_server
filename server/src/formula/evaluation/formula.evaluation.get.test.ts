import { describe, expect, it } from 'vitest';

import {
  FormulaEvaluationGetHandler,
  InMemoryFormulaEvaluationRepo,
  type FormulaEvaluationRecord,
} from './formula.evaluation.get.handler.js';

const TENANT = 'tenant-0001';
const FORMULA_ID = '11111111-1111-4111-8111-111111111111';
const EVAL_ID = '22222222-2222-4222-8222-222222222222';
const EVAL_ID_2 = '33333333-3333-4333-8333-333333333333';
const BUSINESS_DATE = '2024-06-01';

function makeRecord(
  overrides: Partial<FormulaEvaluationRecord> = {},
): FormulaEvaluationRecord {
  return {
    tenantId: TENANT,
    formulaId: FORMULA_ID,
    businessDate: BUSINESS_DATE,
    evaluationId: EVAL_ID,
    status: 'SUCCEEDED',
    result: '42',
    evaluatedAt: '2024-06-01T10:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

function makeHandler(rows: FormulaEvaluationRecord[]): FormulaEvaluationGetHandler {
  return new FormulaEvaluationGetHandler(new InMemoryFormulaEvaluationRepo(rows));
}

describe('formula.evaluation.get', () => {
  it('returns the latest evaluation for the anchored partition (normal path)', async () => {
    const handler = makeHandler([
      makeRecord({ evaluationId: EVAL_ID, version: 1, evaluatedAt: '2024-06-01T10:00:00.000Z' }),
      makeRecord({
        evaluationId: EVAL_ID_2,
        version: 2,
        result: '43',
        evaluatedAt: '2024-06-01T11:00:00.000Z',
      }),
    ]);

    const res = await handler.handle({
      tenantId: TENANT,
      formulaId: FORMULA_ID,
      businessDate: BUSINESS_DATE,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.record.evaluationId).toBe(EVAL_ID_2);
    expect(res.value.record.version).toBe(2);
    expect(res.value.record.tenantId).toBe(TENANT);
    expect(res.value.record.businessDate).toBe(BUSINESS_DATE);
    expect(res.value.etag).toMatch(/^"[0-9a-f]{64}"$/);
  });

  it('returns a specific evaluation by id within the anchor', async () => {
    const handler = makeHandler([
      makeRecord({ evaluationId: EVAL_ID, version: 1 }),
      makeRecord({ evaluationId: EVAL_ID_2, version: 2 }),
    ]);

    const res = await handler.handle({
      tenantId: TENANT,
      formulaId: FORMULA_ID,
      businessDate: BUSINESS_DATE,
      evaluationId: EVAL_ID,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.record.evaluationId).toBe(EVAL_ID);
  });

  it('rejects invalid arguments (missing tenant / bad uuid / bad date)', async () => {
    const handler = makeHandler([makeRecord()]);

    const noTenant = await handler.handle({
      formulaId: FORMULA_ID,
      businessDate: BUSINESS_DATE,
    });
    expect(noTenant.ok).toBe(false);
    if (!noTenant.ok) expect(noTenant.error.code).toBe('TENANT_REQUIRED');

    const badFormula = await handler.handle({
      tenantId: TENANT,
      formulaId: 'not-a-uuid',
      businessDate: BUSINESS_DATE,
    });
    expect(badFormula.ok).toBe(false);
    if (!badFormula.ok) expect(badFormula.error.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler.handle({
      tenantId: TENANT,
      formulaId: FORMULA_ID,
      businessDate: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('ANCHOR_REQUIRED');

    const badEval = await handler.handle({
      tenantId: TENANT,
      formulaId: FORMULA_ID,
      businessDate: BUSINESS_DATE,
      evaluationId: 'xyz',
    });
    expect(badEval.ok).toBe(false);
    if (!badEval.ok) expect(badEval.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent: repeated identical reads return the same record and etag', async () => {
    const handler = makeHandler([makeRecord()]);
    const req = {
      tenantId: TENANT,
      formulaId: FORMULA_ID,
      businessDate: BUSINESS_DATE,
    };

    const first = await handler.handle(req);
    const second = await handler.handle(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.etag).toBe(first.value.etag);
    expect(second.value.record).toEqual(first.value.record);
  });

  it('does not leak across tenants or partitions (NOT_FOUND)', async () => {
    const handler = makeHandler([
      makeRecord({ tenantId: 'tenant-9999' }),
      makeRecord({ businessDate: '2024-06-02' }),
    ]);

    const res = await handler.handle({
      tenantId: TENANT,
      formulaId: FORMULA_ID,
      businessDate: BUSINESS_DATE,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('NOT_FOUND');
  });
});
