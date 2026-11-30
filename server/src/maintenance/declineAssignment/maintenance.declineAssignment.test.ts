import { describe, it, expect } from 'vitest';
import {
  declineAssignment,
  createInMemoryDeps,
  type AssignmentRecord,
} from './maintenance.declineAssignment.handler.js';

const FIXED_NOW = new Date('2024-06-01T10:00:00.000Z');

function seedAssignment(overrides: Partial<AssignmentRecord> = {}): AssignmentRecord {
  return {
    assignmentId: 'asg-1',
    technicianId: 'tech-1',
    status: 'ASSIGNED',
    declinedAt: null,
    declineReason: null,
    ...overrides,
  };
}

describe('maintenance.declineAssignment', () => {
  it('declines an assigned assignment (happy path)', async () => {
    const deps = createInMemoryDeps([seedAssignment()]);
    deps.now = () => FIXED_NOW;

    const result = await declineAssignment(
      {
        assignmentId: 'asg-1',
        technicianId: 'tech-1',
        reason: 'on another emergency call',
        idempotencyKey: 'idem-1',
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.assignmentId).toBe('asg-1');
      expect(result.data.status).toBe('DECLINED');
      expect(result.data.declinedAt).toBe(FIXED_NOW.toISOString());
      expect(result.data.reason).toBe('on another emergency call');
    }

    const stored = await deps.assignmentRepo.findById('asg-1');
    expect(stored?.status).toBe('DECLINED');
    expect(stored?.declineReason).toBe('on another emergency call');
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([seedAssignment()]);

    const missingReason = await declineAssignment(
      { assignmentId: 'asg-1', technicianId: 'tech-1', idempotencyKey: 'idem-x' },
      deps,
    );
    expect(missingReason.ok).toBe(false);
    if (!missingReason.ok) {
      expect(missingReason.error.code).toBe('INVALID_ARGUMENT');
    }

    const shortReason = await declineAssignment(
      { assignmentId: 'asg-1', technicianId: 'tech-1', reason: 'x', idempotencyKey: 'idem-y' },
      deps,
    );
    expect(shortReason.ok).toBe(false);
    if (!shortReason.ok) {
      expect(shortReason.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await declineAssignment('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission', async () => {
    const deps = createInMemoryDeps([seedAssignment()]);
    deps.now = () => FIXED_NOW;

    const payload = {
      assignmentId: 'asg-1',
      technicianId: 'tech-1',
      reason: 'vehicle breakdown',
      idempotencyKey: 'idem-dup',
    };

    const first = await declineAssignment(payload, deps);
    const second = await declineAssignment(payload, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
  });

  it('returns NOT_FOUND for unknown assignment and FORBIDDEN for wrong technician', async () => {
    const deps = createInMemoryDeps([seedAssignment()]);

    const notFound = await declineAssignment(
      {
        assignmentId: 'asg-missing',
        technicianId: 'tech-1',
        reason: 'no access',
        idempotencyKey: 'idem-nf',
      },
      deps,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const forbidden = await declineAssignment(
      {
        assignmentId: 'asg-1',
        technicianId: 'tech-other',
        reason: 'not mine',
        idempotencyKey: 'idem-fb',
      },
      deps,
    );
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error.code).toBe('FORBIDDEN');
    }
  });
});
