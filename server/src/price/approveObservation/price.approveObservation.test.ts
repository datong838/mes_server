import { describe, expect, it, beforeEach } from 'vitest';
import {
  handleApproveObservation,
  type ApproveObservationResponse,
  type HandlerDeps,
  type IdempotencyRecord,
  type IdempotencyRepo,
  type ObservationRecord,
  type ObservationRepo,
} from './price.approveObservation.handler.js';

class InMemoryObservationRepo implements ObservationRepo {
  private readonly store = new Map<string, ObservationRecord>();

  constructor(seed: ObservationRecord[]) {
    for (const rec of seed) {
      this.store.set(rec.observationId, { ...rec });
    }
  }

  async findById(observationId: string): Promise<ObservationRecord | null> {
    const rec = this.store.get(observationId);
    return rec ? { ...rec } : null;
  }

  async updateDecision(
    observationId: string,
    decision: 'approved' | 'rejected',
    reviewerId: string,
    reviewedAt: string,
    comment: string | null,
  ): Promise<ObservationRecord> {
    const rec = this.store.get(observationId);
    if (!rec) {
      throw new Error('observation missing during update');
    }
    const updated: ObservationRecord = {
      ...rec,
      status: decision,
      reviewedBy: reviewerId,
      reviewedAt,
      comment,
    };
    this.store.set(observationId, updated);
    return { ...updated };
  }
}

class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, IdempotencyRecord>();

  async find(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    const rec = this.store.get(idempotencyKey);
    return rec ? { ...rec, response: { ...rec.response } } : null;
  }

  async save(record: IdempotencyRecord): Promise<void> {
    this.store.set(record.idempotencyKey, {
      ...record,
      response: { ...record.response },
    });
  }
}

function buildDeps(seed: ObservationRecord[]): HandlerDeps {
  return {
    observationRepo: new InMemoryObservationRepo(seed),
    idempotencyRepo: new InMemoryIdempotencyRepo(),
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
  };
}

const pendingObservation: ObservationRecord = {
  observationId: 'obs-1',
  status: 'pending',
  reviewedBy: null,
  reviewedAt: null,
  comment: null,
};

describe('price.approveObservation handler', () => {
  let deps: HandlerDeps;

  beforeEach(() => {
    deps = buildDeps([pendingObservation]);
  });

  it('approves a pending observation (happy path)', async () => {
    const result = await handleApproveObservation(deps, {
      observationId: 'obs-1',
      decision: 'approved',
      reviewerId: 'user-42',
      idempotencyKey: 'idem-1',
      comment: 'looks good',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const value: ApproveObservationResponse = result.value;
    expect(value.observationId).toBe('obs-1');
    expect(value.status).toBe('approved');
    expect(value.reviewedBy).toBe('user-42');
    expect(value.reviewedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(value.comment).toBe('looks good');
    expect(value.idempotencyKey).toBe('idem-1');
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const result = await handleApproveObservation(deps, {
      observationId: '',
      decision: 'maybe',
      reviewerId: 'user-42',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const payload = {
      observationId: 'obs-1',
      decision: 'approved' as const,
      reviewerId: 'user-42',
      idempotencyKey: 'idem-dup',
    };

    const first = await handleApproveObservation(deps, payload);
    const second = await handleApproveObservation(deps, payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);
  });

  it('returns NOT_FOUND for unknown observation', async () => {
    const result = await handleApproveObservation(deps, {
      observationId: 'obs-missing',
      decision: 'rejected',
      reviewerId: 'user-42',
      idempotencyKey: 'idem-x',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
