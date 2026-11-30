import { describe, expect, it } from 'vitest';
import {
  approveRetirement,
  FixedClock,
  InMemoryRetirementRepo,
  StaticApproverDirectory,
  type ApproveRetirementRequest,
  type HandlerDeps,
  type RetirementRecord,
} from './masterData.approveRetirement.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function buildDeps(records: RetirementRecord[] = []): HandlerDeps {
  return {
    repo: new InMemoryRetirementRepo({ records }),
    approvers: new StaticApproverDirectory(['approver-1']),
    clock: new FixedClock(FIXED_NOW),
  };
}

function pendingRecord(retirementId = 'ret-1'): RetirementRecord {
  return { retirementId, status: 'PENDING' };
}

function validRequest(overrides: Partial<ApproveRetirementRequest> = {}): ApproveRetirementRequest {
  return {
    retirementId: 'ret-1',
    approverId: 'approver-1',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('masterData.approveRetirement', () => {
  it('approves a pending retirement (happy path)', async () => {
    const deps = buildDeps([pendingRecord()]);
    const result = await approveRetirement(deps, validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      retirementId: 'ret-1',
      status: 'APPROVED',
      approvedBy: 'approver-1',
      approvedAt: FIXED_NOW.toISOString(),
      idempotencyKey: 'idem-key-0001',
    });

    const stored = await deps.repo.findById('ret-1');
    expect(stored?.status).toBe('APPROVED');
  });

  it('rejects invalid arguments', async () => {
    const deps = buildDeps([pendingRecord()]);

    const missingId = await approveRetirement(deps, { approverId: 'approver-1', idempotencyKey: 'idem-key-0001' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) expect(missingId.error.code).toBe('INVALID_ARGUMENT');

    const badKey = await approveRetirement(deps, validRequest({ idempotencyKey: 'short' }));
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await approveRetirement(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with same key', async () => {
    const deps = buildDeps([pendingRecord()]);
    const first = await approveRetirement(deps, validRequest());
    const second = await approveRetirement(deps, validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
  });

  it('returns NOT_FOUND for unknown retirement', async () => {
    const deps = buildDeps([]);
    const result = await approveRetirement(deps, validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('NOT_FOUND');
  });

  it('returns INVALID_STATE when already approved', async () => {
    const deps = buildDeps([
      {
        retirementId: 'ret-1',
        status: 'APPROVED',
        approvedBy: 'approver-1',
        approvedAt: FIXED_NOW.toISOString(),
        idempotencyKey: 'other-key-0001',
      },
    ]);
    const result = await approveRetirement(deps, validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_STATE');
  });

  it('returns FORBIDDEN for unauthorized approver', async () => {
    const deps = buildDeps([pendingRecord()]);
    const result = await approveRetirement(deps, validRequest({ approverId: 'intruder-1' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('FORBIDDEN');
  });
});
