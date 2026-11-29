import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  SCHEMA_VERSION,
  createInMemoryRepo,
  recordMaintenanceExpense,
  type MaintenanceRecord,
  type RecordMaintenanceExpenseRequest,
  type SourceArchive,
} from './mold.recordMaintenanceExpense.handler.js';

const MAINTENANCE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MAINTENANCE_ID = '99999999-9999-4999-8999-999999999999';
const LEGAL_ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const POLICY_REVISION_ID = '33333333-3333-4333-8333-333333333333';
const SCHEMA_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const DOCUMENT_REVISION_ID = '55555555-5555-4555-8555-555555555555';
const APPROVAL_REF = '66666666-6666-4666-8666-666666666666';
const ARCHIVE_DIGEST = 'a'.repeat(64);

const FIXED_NOW = new Date('2024-05-06T08:09:10.123Z');
const FIXED_RECEIPT_ID = '77777777-7777-4777-8777-777777777777';

const SOURCE_ARCHIVE: SourceArchive = {
  schemaRevisionId: SCHEMA_REVISION_ID,
  documentRevisionId: DOCUMENT_REVISION_ID,
  digest: ARCHIVE_DIGEST,
};

function seedMaintenance(overrides: Partial<MaintenanceRecord> = {}): MaintenanceRecord {
  return {
    id: MAINTENANCE_ID,
    version: 3n,
    legalEntityId: null,
    costCurrencyCode: null,
    costBasis: 'unknown',
    costAmount: null,
    stateSourceArchive: { ...SOURCE_ARCHIVE },
    ...overrides,
  };
}

function baseRequest(
  overrides: Partial<RecordMaintenanceExpenseRequest> = {},
): RecordMaintenanceExpenseRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-1',
    businessDate: '2024-05-06',
    reason: 'record estimated maintenance cost',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: null,
    subjectId: null,
    payload: {
      kind: 'set_basis',
      maintenance: { id: MAINTENANCE_ID, expectedVersion: '3' },
      legalEntityId: LEGAL_ENTITY_ID,
      costCurrencyCode: 'CNY',
      policyRevisionId: POLICY_REVISION_ID,
      sourceArchive: { ...SOURCE_ARCHIVE },
      basis: { kind: 'estimated', amount: '1234.5000' },
    },
    ...overrides,
  };
}

function makeDeps(records: readonly MaintenanceRecord[] = [seedMaintenance()]) {
  return {
    repo: createInMemoryRepo({ maintenances: records }),
    now: () => FIXED_NOW,
    generateId: () => FIXED_RECEIPT_ID,
  };
}

describe('mold.recordMaintenanceExpense', () => {
  it('records an estimated cost basis and returns the completed receipt', async () => {
    const deps = makeDeps();
    const result = await recordMaintenanceExpense(baseRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const response = result.value;
    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-1');
    expect(response.receipt.receiptId).toBe(FIXED_RECEIPT_ID);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.receipt.completedAt).toBe('2024-05-06T08:09:10.123000Z');
    expect(response.receipt.completedAt).toMatch(
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$/,
    );

    expect(response.result.kind).toBe('basis_recorded');
    expect(response.result.maintenance.maintenanceId).toBe(MAINTENANCE_ID);
    expect(response.result.maintenance.maintenanceVersion).toBe('4');
    expect(response.result.maintenance.costBasis).toBe('estimated');
    expect(response.result.maintenance.costAmount).toBe('1234.5000');
    expect(response.result.maintenance.costCurrencyCode).toBe('CNY');
    expect(response.result.maintenance.legalEntityId).toBe(LEGAL_ENTITY_ID);

    const stored = await deps.repo.getMaintenance(MAINTENANCE_ID);
    expect(stored?.version).toBe(4n);
    expect(stored?.costBasis).toBe('estimated');
    expect(stored?.costAmount).toBe('1234.5000');
  });

  it('accepts an unknown basis with null legal entity and null currency', async () => {
    const deps = makeDeps();
    const request = baseRequest({
      idempotencyKey: 'idem-unknown',
      payload: {
        kind: 'set_basis',
        maintenance: { id: MAINTENANCE_ID, expectedVersion: '3' },
        legalEntityId: null,
        costCurrencyCode: null,
        policyRevisionId: POLICY_REVISION_ID,
        sourceArchive: { ...SOURCE_ARCHIVE },
        basis: { kind: 'unknown', amount: null },
      },
    });

    const result = await recordMaintenanceExpense(request, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.result.maintenance.costBasis).toBe('unknown');
    expect(result.value.result.maintenance.costAmount).toBeNull();
    expect(result.value.result.maintenance.legalEntityId).toBeNull();
  });

  it('rejects invalid parameters with INVALID_REQUEST and issue details', async () => {
    const deps = makeDeps();
    const broken = {
      ...baseRequest(),
      businessDate: '2024-02-31',
      reason: '',
      approvalRef: 'not-a-uuid',
    };

    const result = await recordMaintenanceExpense(broken, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_REQUEST');
    const issues = result.error.details?.['issues'] as string[] | undefined;
    expect(Array.isArray(issues)).toBe(true);
    expect((issues ?? []).length).toBeGreaterThanOrEqual(3);
    expect((await deps.repo.getMaintenance(MAINTENANCE_ID))?.version).toBe(3n);
  });

  it('rejects a monetary basis without legal entity or currency', async () => {
    const deps = makeDeps();
    const request = baseRequest({
      payload: {
        kind: 'set_basis',
        maintenance: { id: MAINTENANCE_ID, expectedVersion: '3' },
        legalEntityId: null,
        costCurrencyCode: null,
        policyRevisionId: POLICY_REVISION_ID,
        sourceArchive: { ...SOURCE_ARCHIVE },
        basis: { kind: 'no_charge', amount: '0' },
      },
    });

    const result = await recordMaintenanceExpense(request, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_REQUEST');
    expect((result.error.details?.['issues'] as string[]).length).toBeGreaterThan(0);
  });

  it('replays a duplicated submission without mutating the aggregate twice', async () => {
    const deps = makeDeps();
    const request = baseRequest();

    const first = await recordMaintenanceExpense(request, deps);
    const second = await recordMaintenanceExpense(request, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.requestDigest).toBe(first.value.receipt.requestDigest);
    expect(second.value.result.maintenance.maintenanceVersion).toBe('4');
    expect((await deps.repo.getMaintenance(MAINTENANCE_ID))?.version).toBe(4n);
  });

  it('rejects the same idempotency key with a different payload', async () => {
    const deps = makeDeps();
    expect((await recordMaintenanceExpense(baseRequest(), deps)).ok).toBe(true);

    const conflicting = await recordMaintenanceExpense(
      baseRequest({ reason: 'a different reason for the same key' }),
      deps,
    );

    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await deps.repo.getMaintenance(MAINTENANCE_ID))?.version).toBe(4n);
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT', async () => {
    const deps = makeDeps([seedMaintenance({ version: 7n })]);
    const result = await recordMaintenanceExpense(baseRequest(), deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('VERSION_CONFLICT');
    expect(result.error.details?.['actualVersion']).toBe('7');
    expect((await deps.repo.getMaintenance(MAINTENANCE_ID))?.version).toBe(7n);
  });

  it('reports MAINTENANCE_NOT_FOUND for an unknown maintenance id', async () => {
    const deps = makeDeps();
    const request = baseRequest({
      payload: {
        kind: 'allocate_expense',
        maintenance: { id: OTHER_MAINTENANCE_ID, expectedVersion: '1' },
        legalEntityId: LEGAL_ENTITY_ID,
        costCurrencyCode: 'CNY',
        sourceArchive: { ...SOURCE_ARCHIVE },
        actualAmount: '88.00',
      },
    });

    const result = await recordMaintenanceExpense(request, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MAINTENANCE_NOT_FOUND');
  });
});
