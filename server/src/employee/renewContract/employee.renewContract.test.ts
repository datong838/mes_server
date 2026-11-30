import { describe, expect, it } from 'vitest';
import {
  createInMemoryStore,
  renewContract,
  type EmployeeRecord,
  type HandlerDeps,
  type RenewContractRequest,
} from './employee.renewContract.handler.js';

function baseEmployee(overrides: Partial<EmployeeRecord> = {}): EmployeeRecord {
  return {
    employeeId: 'emp-001',
    tenantId: 'tenant-001',
    status: 'active',
    contractId: 'contract-001',
    contractEndDate: '2025-12-31',
    contractVersion: 1,
    ...overrides,
  };
}

function baseRequest(overrides: Partial<RenewContractRequest> = {}): RenewContractRequest {
  return {
    tenantId: 'tenant-001',
    employeeId: 'emp-001',
    contractId: 'contract-001',
    newEndDate: '2026-12-31',
    idempotencyKey: 'idem-key-001',
    operatorId: 'hr-001',
    ...overrides,
  };
}

function makeDeps(employee: EmployeeRecord = baseEmployee()): HandlerDeps {
  const store = createInMemoryStore({ employees: [employee] });
  return {
    employeeRepo: store.employeeRepo,
    idempotencyRepo: store.idempotencyRepo,
    clock: { now: () => new Date('2025-06-01T00:00:00.000Z') },
  };
}

describe('employee.renewContract', () => {
  it('renews an active employee contract (happy path)', async () => {
    const deps = makeDeps();
    const result = await renewContract(deps, baseRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.employeeId).toBe('emp-001');
    expect(result.data.contractId).toBe('contract-001');
    expect(result.data.previousEndDate).toBe('2025-12-31');
    expect(result.data.newEndDate).toBe('2026-12-31');
    expect(result.data.contractVersion).toBe(2);
    expect(result.data.renewedAt).toBe('2025-06-01T00:00:00.000Z');

    const stored = await deps.employeeRepo.findById('tenant-001', 'emp-001');
    expect(stored?.contractEndDate).toBe('2026-12-31');
    expect(stored?.contractVersion).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    const missing = await renewContract(deps, { tenantId: 'tenant-001' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badDate = await renewContract(deps, baseRequest({ newEndDate: '2026-13-45' }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_ARGUMENT');
      expect(badDate.error.details?.['field']).toBe('newEndDate');
    }

    const notObject = await renewContract(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const first = await renewContract(deps, baseRequest());
    expect(first.ok).toBe(true);

    const second = await renewContract(deps, baseRequest());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.data).toEqual(first.data);

    const stored = await deps.employeeRepo.findById('tenant-001', 'emp-001');
    expect(stored?.contractVersion).toBe(2);
  });

  it('rejects reuse of an idempotency key for a different contract', async () => {
    const deps = makeDeps();
    const first = await renewContract(deps, baseRequest());
    expect(first.ok).toBe(true);

    const conflict = await renewContract(
      deps,
      baseRequest({ contractId: 'contract-999', newEndDate: '2027-12-31' }),
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('rejects renewal when employee is not active', async () => {
    const deps = makeDeps(baseEmployee({ status: 'terminated' }));
    const result = await renewContract(deps, baseRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('EMPLOYEE_NOT_ACTIVE');
    }
  });

  it('rejects renewal when new end date is not later than current', async () => {
    const deps = makeDeps();
    const result = await renewContract(deps, baseRequest({ newEndDate: '2025-01-01' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_DATE_RANGE');
    }
  });

  it('returns EMPLOYEE_NOT_FOUND for unknown employee', async () => {
    const deps = makeDeps();
    const result = await renewContract(deps, baseRequest({ employeeId: 'emp-404' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('EMPLOYEE_NOT_FOUND');
    }
  });
});
