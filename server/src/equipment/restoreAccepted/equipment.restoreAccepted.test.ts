import { describe, expect, it, beforeEach } from 'vitest';
import {
  restoreAccepted,
  type AcceptanceRecord,
  type Clock,
  type EquipmentRepo,
  type HandlerDeps,
  type IdempotencyStore,
  type RestoreAcceptedResponse,
} from './equipment.restoreAccepted.handler.js';

class InMemoryRepo implements EquipmentRepo {
  private records = new Map<string, AcceptanceRecord>();

  seed(record: AcceptanceRecord): void {
    this.records.set(`${record.equipmentId}:${record.acceptanceId}`, { ...record });
  }

  async findAcceptance(
    equipmentId: string,
    acceptanceId: string,
  ): Promise<AcceptanceRecord | null> {
    const found = this.records.get(`${equipmentId}:${acceptanceId}`);
    return found ? { ...found } : null;
  }

  async markRestored(
    equipmentId: string,
    acceptanceId: string,
    restoredAt: string,
  ): Promise<AcceptanceRecord> {
    const key = `${equipmentId}:${acceptanceId}`;
    const existing = this.records.get(key);
    if (!existing) {
      throw new Error('record missing');
    }
    const updated: AcceptanceRecord = { ...existing, status: 'restored', restoredAt };
    this.records.set(key, updated);
    return { ...updated };
  }
}

class InMemoryIdempotency implements IdempotencyStore {
  private store = new Map<string, RestoreAcceptedResponse>();

  async get(key: string): Promise<RestoreAcceptedResponse | null> {
    const found = this.store.get(key);
    return found ? { ...found } : null;
  }

  async set(key: string, value: RestoreAcceptedResponse): Promise<void> {
    this.store.set(key, { ...value });
  }
}

class FixedClock implements Clock {
  constructor(private readonly fixed: Date) {}
  now(): Date {
    return this.fixed;
  }
}

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');

function buildDeps(): { deps: HandlerDeps; repo: InMemoryRepo } {
  const repo = new InMemoryRepo();
  const deps: HandlerDeps = {
    repo,
    idempotency: new InMemoryIdempotency(),
    clock: new FixedClock(FIXED_NOW),
  };
  return { deps, repo };
}

const validRequest = {
  equipmentId: 'EQ-1001',
  acceptanceId: 'ACC-2002',
  operatorId: 'OP-3003',
  reason: 're-accept after calibration',
  idempotencyKey: 'idem-key-0001',
};

describe('equipment.restoreAccepted', () => {
  let repo: InMemoryRepo;
  let deps: HandlerDeps;

  beforeEach(() => {
    const built = buildDeps();
    repo = built.repo;
    deps = built.deps;
    repo.seed({
      equipmentId: 'EQ-1001',
      acceptanceId: 'ACC-2002',
      status: 'accepted',
      restoredAt: null,
    });
  });

  it('restores an accepted record on the happy path', async () => {
    const result = await restoreAccepted(validRequest, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('restored');
    expect(result.value.equipmentId).toBe('EQ-1001');
    expect(result.value.acceptanceId).toBe('ACC-2002');
    expect(result.value.restoredAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotencyKey).toBe('idem-key-0001');

    const persisted = await repo.findAcceptance('EQ-1001', 'ACC-2002');
    expect(persisted?.status).toBe('restored');
    expect(persisted?.restoredAt).toBe(FIXED_NOW.toISOString());
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const missing = await restoreAccepted(
      { equipmentId: 'EQ-1001', acceptanceId: 'ACC-2002', operatorId: 'OP-3003' },
      deps,
    );
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');
    expect(missing.error.details?.field).toBe('idempotencyKey');

    const badId = await restoreAccepted(
      { ...validRequest, equipmentId: 'bad id with spaces' },
      deps,
    );
    expect(badId.ok).toBe(false);
    if (badId.ok) return;
    expect(badId.error.code).toBe('INVALID_ARGUMENT');
    expect(badId.error.details?.field).toBe('equipmentId');

    const notObject = await restoreAccepted('nope', deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const first = await restoreAccepted(validRequest, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await restoreAccepted(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value).toEqual(first.value);
    expect(second.value.restoredAt).toBe(first.value.restoredAt);
  });

  it('returns NOT_FOUND when the acceptance does not exist', async () => {
    const result = await restoreAccepted(
      { ...validRequest, acceptanceId: 'ACC-9999' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('returns CONFLICT when idempotency key is reused for another acceptance', async () => {
    const first = await restoreAccepted(validRequest, deps);
    expect(first.ok).toBe(true);

    repo.seed({
      equipmentId: 'EQ-1001',
      acceptanceId: 'ACC-7777',
      status: 'accepted',
      restoredAt: null,
    });

    const conflict = await restoreAccepted(
      { ...validRequest, acceptanceId: 'ACC-7777' },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('CONFLICT');
  });
});
