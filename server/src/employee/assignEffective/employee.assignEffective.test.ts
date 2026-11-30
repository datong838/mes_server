import { describe, expect, it } from 'vitest';
import {
  assignEffective,
  validateRequest,
  type Deps,
  type EmployeeAssignEffectiveResponse,
} from './employee.assignEffective.handler.js';

function makeDeps(knownEmployees: string[] = ['emp-1']): Deps {
  const employees = new Set(knownEmployees);
  const byKey = new Map<string, EmployeeAssignEffectiveResponse>();
  let seq = 0;
  return {
    employeeRepo: {
      async exists(employeeId: string): Promise<boolean> {
        return employees.has(employeeId);
      },
    },
    assignmentRepo: {
      async findByIdempotencyKey(key: string): Promise<EmployeeAssignEffectiveResponse | null> {
        return byKey.get(key) ?? null;
      },
      async insert(record: EmployeeAssignEffectiveResponse, idempotencyKey: string | null): Promise<void> {
        if (idempotencyKey !== null) byKey.set(idempotencyKey, record);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => `asg-${++seq}` },
  };
}

describe('employee.assignEffective', () => {
  it('creates an effective assignment on the happy path', async () => {
    const deps = makeDeps();
    const result = await assignEffective(deps, {
      employeeId: 'emp-1',
      effectiveFrom: '2024-02-01',
      effectiveTo: '2024-12-31',
      reason: 'promotion',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.employeeId).toBe('emp-1');
    expect(result.value.effectiveFrom).toBe('2024-02-01');
    expect(result.value.effectiveTo).toBe('2024-12-31');
    expect(result.value.status).toBe('ACTIVE');
    expect(result.value.assignmentId).toBe('asg-1');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const missing = await assignEffective(deps, { effectiveFrom: '2024-02-01' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('INVALID_ARGUMENT');

    const badDate = await assignEffective(deps, {
      employeeId: 'emp-1',
      effectiveFrom: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.code).toBe('INVALID_ARGUMENT');

    const badRange = await assignEffective(deps, {
      employeeId: 'emp-1',
      effectiveFrom: '2024-06-01',
      effectiveTo: '2024-05-01',
    });
    expect(badRange.ok).toBe(false);
    if (!badRange.ok) expect(badRange.code).toBe('EFFECTIVE_RANGE_INVALID');

    const notFound = await assignEffective(deps, {
      employeeId: 'emp-unknown',
      effectiveFrom: '2024-02-01',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('EMPLOYEE_NOT_FOUND');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const payload = {
      employeeId: 'emp-1',
      effectiveFrom: '2024-03-01',
      idempotencyKey: 'key-abc',
    };
    const first = await assignEffective(deps, payload);
    const second = await assignEffective(deps, payload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.assignmentId).toBe(first.value.assignmentId);

    const conflict = await assignEffective(deps, {
      employeeId: 'emp-2',
      effectiveFrom: '2024-03-01',
      idempotencyKey: 'key-abc',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('validateRequest normalizes optional fields', () => {
    const result = validateRequest({ employeeId: 'emp-1', effectiveFrom: '2024-01-01' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.effectiveTo).toBeNull();
    expect(result.value.reason).toBeNull();
    expect(result.value.idempotencyKey).toBeNull();
  });
});
