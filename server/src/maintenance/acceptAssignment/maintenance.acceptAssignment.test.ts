import { describe, it, expect, beforeEach } from 'vitest';
import {
  acceptAssignment,
  type AssignmentRecord,
  type AssignmentRepo,
  type HandlerDeps,
} from './maintenance.acceptAssignment.handler.js';

class InMemoryRepo implements AssignmentRepo {
  private store = new Map<string, AssignmentRecord>();
  public saveCalls = 0;

  seed(record: AssignmentRecord): void {
    this.store.set(record.assignmentId, { ...record });
  }

  async findById(assignmentId: string): Promise<AssignmentRecord | null> {
    const found = this.store.get(assignmentId);
    return found ? { ...found } : null;
  }

  async saveAccepted(
    assignmentId: string,
    technicianId: string,
    acceptedAt: string,
    note: string | null,
    idempotencyKey: string,
  ): Promise<AssignmentRecord> {
    this.saveCalls += 1;
    const updated: AssignmentRecord = {
      assignmentId,
      technicianId,
      status: 'ACCEPTED',
      acceptedAt,
      note,
      idempotencyKey,
    };
    this.store.set(assignmentId, updated);
    return { ...updated };
  }
}

function makeDeps(repo: AssignmentRepo): HandlerDeps {
  let counter = 0;
  return {
    repo,
    newId: () => `idem-${++counter}`,
    now: () => new Date('2025-01-01T00:00:00.000Z'),
  };
}

function seedPending(repo: InMemoryRepo, assignmentId = 'asg-1', technicianId = 'tech-1'): void {
  repo.seed({
    assignmentId,
    technicianId,
    status: 'PENDING',
    acceptedAt: null,
    note: null,
    idempotencyKey: null,
  });
}

describe('maintenance.acceptAssignment', () => {
  let repo: InMemoryRepo;
  let deps: HandlerDeps;

  beforeEach(() => {
    repo = new InMemoryRepo();
    deps = makeDeps(repo);
  });

  it('accepts a pending assignment (happy path)', async () => {
    seedPending(repo);
    const res = await acceptAssignment(
      { assignmentId: 'asg-1', technicianId: 'tech-1', note: 'on my way' },
      deps,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.status).toBe('ACCEPTED');
      expect(res.data.assignmentId).toBe('asg-1');
      expect(res.data.technicianId).toBe('tech-1');
      expect(res.data.note).toBe('on my way');
      expect(res.data.acceptedAt).toBe('2025-01-01T00:00:00.000Z');
      expect(res.data.idempotencyKey).toBe('idem-1');
    }
    expect(repo.saveCalls).toBe(1);
  });

  it('rejects invalid input (missing technicianId)', async () => {
    seedPending(repo);
    const res = await acceptAssignment({ assignmentId: 'asg-1' }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('INVALID_ARGUMENT');
    }
    expect(repo.saveCalls).toBe(0);
  });

  it('rejects non-object input', async () => {
    const res = await acceptAssignment('not-an-object', deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission', async () => {
    seedPending(repo);
    const first = await acceptAssignment({ assignmentId: 'asg-1', technicianId: 'tech-1' }, deps);
    const second = await acceptAssignment({ assignmentId: 'asg-1', technicianId: 'tech-1' }, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.status).toBe('ACCEPTED');
      expect(second.data.acceptedAt).toBe(first.data.acceptedAt);
      expect(second.data.idempotencyKey).toBe(first.data.idempotencyKey);
    }
    expect(repo.saveCalls).toBe(1);
  });

  it('returns NOT_FOUND for unknown assignment', async () => {
    const res = await acceptAssignment({ assignmentId: 'missing', technicianId: 'tech-1' }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('NOT_FOUND');
    }
  });

  it('returns CONFLICT when technician mismatches', async () => {
    seedPending(repo, 'asg-1', 'tech-1');
    const res = await acceptAssignment({ assignmentId: 'asg-1', technicianId: 'tech-2' }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('CONFLICT');
    }
  });
});
