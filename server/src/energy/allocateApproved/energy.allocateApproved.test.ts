import { describe, expect, it } from 'vitest';
import {
  InMemoryEnergyAllocateApprovedRepo,
  createEnergyAllocateApprovedHandler,
  newAllocationId,
  type AllocationRecord,
  type Clock,
} from './energy.allocateApproved.handler.js';

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');
const fixedClock: Clock = { now: () => FIXED_NOW };

function setup(): {
  repo: InMemoryEnergyAllocateApprovedRepo;
  handler: ReturnType<typeof createEnergyAllocateApprovedHandler>;
  allocationId: string;
} {
  const repo = new InMemoryEnergyAllocateApprovedRepo();
  const allocationId = newAllocationId();
  const pending: AllocationRecord = {
    allocationId,
    status: 'PENDING',
    approverId: null,
    approvedAt: null,
  };
  repo.seedAllocation(pending);
  const handler = createEnergyAllocateApprovedHandler(repo, fixedClock);
  return { repo, handler, allocationId };
}

describe('energy.allocateApproved handler', () => {
  it('approves a pending allocation (happy path)', async () => {
    const { handler, allocationId } = setup();
    const result = await handler({
      allocationId,
      approverId: 'user-42',
      approved: true,
      comment: 'looks good',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.allocationId).toBe(allocationId);
    expect(result.value.status).toBe('APPROVED');
    expect(result.value.approverId).toBe('user-42');
    expect(result.value.approvedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.replayed).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = setup();

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');

    const badUuid = await handler({
      allocationId: 'not-a-uuid',
      approverId: 'user-42',
      approved: true,
      idempotencyKey: 'idem-x',
    });
    expect(badUuid.ok).toBe(false);
    if (!badUuid.ok) expect(badUuid.code).toBe('INVALID_ARGUMENT');

    const missingKey = await handler({
      allocationId: newAllocationId(),
      approverId: 'user-42',
      approved: true,
    });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const badApproved = await handler({
      allocationId: newAllocationId(),
      approverId: 'user-42',
      approved: 'yes',
      idempotencyKey: 'idem-y',
    });
    expect(badApproved.ok).toBe(false);
    if (!badApproved.ok) expect(badApproved.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same response for a duplicate submission (idempotency)', async () => {
    const { handler, allocationId } = setup();
    const payload = {
      allocationId,
      approverId: 'user-42',
      approved: true,
      idempotencyKey: 'idem-dup',
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.replayed).toBe(true);
    expect(second.value.status).toBe(first.value.status);
    expect(second.value.approvedAt).toBe(first.value.approvedAt);
    expect(second.value.allocationId).toBe(first.value.allocationId);
  });

  it('returns NOT_FOUND for unknown allocation and CONFLICT for non-pending', async () => {
    const { handler, repo } = setup();

    const missing = await handler({
      allocationId: newAllocationId(),
      approverId: 'user-42',
      approved: true,
      idempotencyKey: 'idem-missing',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('NOT_FOUND');

    const doneId = newAllocationId();
    repo.seedAllocation({
      allocationId: doneId,
      status: 'APPROVED',
      approverId: 'user-1',
      approvedAt: FIXED_NOW.toISOString(),
    });
    const conflict = await handler({
      allocationId: doneId,
      approverId: 'user-42',
      approved: false,
      idempotencyKey: 'idem-conflict',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('CONFLICT');
  });
});
