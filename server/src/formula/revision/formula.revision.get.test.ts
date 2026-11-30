import { describe, it, expect } from 'vitest';
import {
  FormulaRevisionGetHandler,
  FormulaRevisionGetErrorCode,
  InMemoryFormulaRevisionRepo,
  formulaRevisionGetRequestSchema,
  type FormulaRevisionRow,
} from './formula.revision.get.handler.js';

const TENANT = 'tenant-a';
const FORMULA_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const REVISION_DATE = '2024-05-01';
const REVISION_NO = 2;

function makeRow(overrides: Partial<FormulaRevisionRow> = {}): FormulaRevisionRow {
  return {
    tenant_id: TENANT,
    formula_id: FORMULA_ID,
    revision_date: REVISION_DATE,
    revision_no: REVISION_NO,
    status: 'published',
    expression: 'a + b * c',
    checksum: 'sha256:deadbeef',
    created_by: 'user-1',
    created_at: '2024-05-01T10:00:00.000Z',
    updated_at: '2024-05-01T10:05:00.000Z',
    ...overrides,
  };
}

function makeHandler(rows: FormulaRevisionRow[]): FormulaRevisionGetHandler {
  return new FormulaRevisionGetHandler(new InMemoryFormulaRevisionRepo(rows));
}

const validInput = {
  tenantId: TENANT,
  formulaId: FORMULA_ID,
  revisionDate: REVISION_DATE,
  revisionNo: REVISION_NO,
};

describe('formula.revision.get', () => {
  it('returns the revision on the happy path (tenant + partition + date anchored)', async () => {
    const handler = makeHandler([makeRow()]);
    const result = await handler.handle(validInput);

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.data).toEqual({
      tenantId: TENANT,
      formulaId: FORMULA_ID,
      revisionDate: REVISION_DATE,
      revisionNo: REVISION_NO,
      status: 'published',
      expression: 'a + b * c',
      checksum: 'sha256:deadbeef',
      createdBy: 'user-1',
      createdAt: '2024-05-01T10:00:00.000Z',
      updatedAt: '2024-05-01T10:05:00.000Z',
    });
  });

  it('rejects invalid input (missing tenant, bad uuid, bad date, bad revisionNo)', async () => {
    const handler = makeHandler([makeRow()]);

    const missingTenant = await handler.handle({
      formulaId: FORMULA_ID,
      revisionDate: REVISION_DATE,
      revisionNo: REVISION_NO,
    });
    expect(missingTenant.ok).toBe(false);
    expect(missingTenant.status).toBe(400);
    expect(missingTenant.error?.code).toBe(
      FormulaRevisionGetErrorCode.INVALID_INPUT,
    );

    const badUuid = await handler.handle({
      ...validInput,
      formulaId: 'not-a-uuid',
    });
    expect(badUuid.ok).toBe(false);
    expect(badUuid.status).toBe(400);

    const badDate = await handler.handle({
      ...validInput,
      revisionDate: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    expect(badDate.status).toBe(400);

    const badRevisionNo = await handler.handle({
      ...validInput,
      revisionNo: 0,
    });
    expect(badRevisionNo.ok).toBe(false);
    expect(badRevisionNo.status).toBe(400);

    const parsed = formulaRevisionGetRequestSchema.safeParse(validInput);
    expect(parsed.success).toBe(true);
  });

  it('is idempotent: repeated identical reads return the same result', async () => {
    const handler = makeHandler([makeRow()]);

    const first = await handler.handle(validInput);
    const second = await handler.handle(validInput);
    const third = await handler.handle({ ...validInput });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    expect(second.data).toEqual(first.data);
    expect(third.data).toEqual(first.data);
  });

  it('returns NOT_FOUND when the anchored key does not match any row', async () => {
    const handler = makeHandler([makeRow()]);

    const wrongTenant = await handler.handle({ ...validInput, tenantId: 'tenant-b' });
    expect(wrongTenant.ok).toBe(false);
    expect(wrongTenant.status).toBe(404);
    expect(wrongTenant.error?.code).toBe(FormulaRevisionGetErrorCode.NOT_FOUND);

    const wrongDate = await handler.handle({
      ...validInput,
      revisionDate: '2024-05-02',
    });
    expect(wrongDate.ok).toBe(false);
    expect(wrongDate.status).toBe(404);

    const wrongRevision = await handler.handle({ ...validInput, revisionNo: 99 });
    expect(wrongRevision.ok).toBe(false);
    expect(wrongRevision.status).toBe(404);
  });
});
