import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  withdrawSubmission,
  type SubmissionRecord,
} from './formula.withdrawSubmission.handler.js';

function seedRecord(overrides: Partial<SubmissionRecord> = {}): SubmissionRecord {
  return {
    submissionId: 'sub-1',
    formulaId: 'formula-1',
    status: 'SUBMITTED',
    submittedBy: 'user-1',
    withdrawnAt: null,
    ...overrides,
  };
}

const fixedClock = {
  now(): Date {
    return new Date('2024-01-01T00:00:00.000Z');
  },
};

describe('formula.withdrawSubmission', () => {
  it('withdraws a submitted submission (normal path)', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    deps.clock = fixedClock;
    const result = await withdrawSubmission(
      {
        formulaId: 'formula-1',
        submissionId: 'sub-1',
        operatorId: 'user-1',
        idempotencyKey: 'key-1',
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('WITHDRAWN');
      expect(result.value.withdrawnAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.value.idempotentReplay).toBe(false);
    }
    const stored = await deps.submissionRepo.findById('sub-1');
    expect(stored?.status).toBe('WITHDRAWN');
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const missing = await withdrawSubmission(
      { formulaId: 'formula-1', submissionId: 'sub-1' },
      deps,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('INVALID_ARGUMENT');
    }
    const notObject = await withdrawSubmission('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same key', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    deps.clock = fixedClock;
    const req = {
      formulaId: 'formula-1',
      submissionId: 'sub-1',
      operatorId: 'user-1',
      idempotencyKey: 'key-dup',
    };
    const first = await withdrawSubmission(req, deps);
    const second = await withdrawSubmission(req, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.idempotentReplay).toBe(true);
      expect(second.value.withdrawnAt).toBe(first.value.withdrawnAt);
    }
  });

  it('returns NOT_FOUND for unknown submission', async () => {
    const deps = createInMemoryDeps([]);
    const result = await withdrawSubmission(
      {
        formulaId: 'formula-1',
        submissionId: 'missing',
        operatorId: 'user-1',
        idempotencyKey: 'key-x',
      },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('NOT_FOUND');
    }
  });

  it('returns CONFLICT when status is not withdrawable', async () => {
    const deps = createInMemoryDeps([seedRecord({ status: 'APPROVED' })]);
    const result = await withdrawSubmission(
      {
        formulaId: 'formula-1',
        submissionId: 'sub-1',
        operatorId: 'user-1',
        idempotencyKey: 'key-c',
      },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('CONFLICT');
    }
  });
});
