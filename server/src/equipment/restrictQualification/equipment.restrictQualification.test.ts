import { describe, expect, it, beforeEach } from 'vitest';
import {
  restrictQualification,
  type EquipmentRecord,
  type QualificationRecord,
  type RestrictionRecord,
  type HandlerDeps,
} from './equipment.restrictQualification.handler.js';

interface InMemoryStore {
  equipment: Map<string, EquipmentRecord>;
  qualification: Map<string, QualificationRecord>;
  restrictions: RestrictionRecord[];
}

function createDeps(store: InMemoryStore): HandlerDeps {
  let seq = 0;
  return {
    equipmentRepo: {
      async findEquipment(id) {
        return store.equipment.get(id) ?? null;
      },
    },
    qualificationRepo: {
      async findQualification(id) {
        return store.qualification.get(id) ?? null;
      },
    },
    restrictionRepo: {
      async findByRequestId(requestId) {
        return store.restrictions.find((r) => r.requestId === requestId) ?? null;
      },
      async findActiveRestriction(equipmentId, qualificationId) {
        return (
          store.restrictions.find(
            (r) =>
              r.equipmentId === equipmentId &&
              r.qualificationId === qualificationId &&
              r.status === 'RESTRICTED',
          ) ?? null
        );
      },
      async insert(record) {
        store.restrictions.push(record);
        return record;
      },
    },
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `id-${++seq}`,
  };
}

function seedStore(): InMemoryStore {
  return {
    equipment: new Map([
      ['eq-1', { equipmentId: 'eq-1', tenantId: 't-1', active: true }],
      ['eq-2', { equipmentId: 'eq-2', tenantId: 't-2', active: true }],
    ]),
    qualification: new Map([
      ['q-1', { qualificationId: 'q-1', tenantId: 't-1', active: true }],
      ['q-2', { qualificationId: 'q-2', tenantId: 't-2', active: true }],
    ]),
    restrictions: [],
  };
}

const validRequest = {
  equipmentId: 'eq-1',
  qualificationId: 'q-1',
  reason: 'safety inspection failed',
  operatorId: 'op-1',
  requestId: 'req-1',
};

describe('equipment.restrictQualification', () => {
  let store: InMemoryStore;
  let deps: HandlerDeps;

  beforeEach(() => {
    store = seedStore();
    deps = createDeps(store);
  });

  it('restricts a qualification on the happy path', async () => {
    const result = await restrictQualification(validRequest, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('RESTRICTED');
    expect(result.data.equipmentId).toBe('eq-1');
    expect(result.data.qualificationId).toBe('q-1');
    expect(result.data.reason).toBe('safety inspection failed');
    expect(result.data.idempotent).toBe(false);
    expect(store.restrictions).toHaveLength(1);
  });

  it('rejects invalid arguments', async () => {
    const missing = await restrictQualification({ equipmentId: 'eq-1' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badId = await restrictQualification(
      { ...validRequest, equipmentId: 'bad id!' },
      deps,
    );
    expect(badId.ok).toBe(false);
    if (badId.ok) return;
    expect(badId.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await restrictQualification(null, deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission with same requestId', async () => {
    const first = await restrictQualification(validRequest, deps);
    expect(first.ok).toBe(true);
    const second = await restrictQualification(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.restrictionId).toBe(first.data.restrictionId);
    expect(store.restrictions).toHaveLength(1);
  });

  it('returns EQUIPMENT_NOT_FOUND for unknown equipment', async () => {
    const result = await restrictQualification(
      { ...validRequest, equipmentId: 'eq-unknown' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('EQUIPMENT_NOT_FOUND');
  });

  it('rejects cross-tenant equipment/qualification pairing', async () => {
    const result = await restrictQualification(
      { ...validRequest, equipmentId: 'eq-2', qualificationId: 'q-1' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });
});
