import { describe, it, expect, beforeEach } from 'vitest';
import {
  recordCommissioning,
  validateRequest,
  type CommissioningRecord,
  type CommissioningRepo,
  type EquipmentRepo,
  type HandlerDeps,
} from './equipment.recordCommissioning.handler.js';

class InMemoryCommissioningRepo implements CommissioningRepo {
  private readonly byKey = new Map<string, CommissioningRecord>();
  private readonly byNo = new Map<string, CommissioningRecord>();
  public insertCalls = 0;

  async findByIdempotencyKey(key: string): Promise<CommissioningRecord | null> {
    return this.byKey.get(key) ?? null;
  }

  async findByCommissioningNo(commissioningNo: string): Promise<CommissioningRecord | null> {
    return this.byNo.get(commissioningNo) ?? null;
  }

  async insert(record: CommissioningRecord): Promise<CommissioningRecord> {
    this.insertCalls += 1;
    this.byKey.set(record.idempotencyKey, record);
    this.byNo.set(record.commissioningNo, record);
    return record;
  }
}

class InMemoryEquipmentRepo implements EquipmentRepo {
  constructor(private readonly ids: Set<string>) {}
  async exists(equipmentId: string): Promise<boolean> {
    return this.ids.has(equipmentId);
  }
}

function makeDeps(overrides?: Partial<HandlerDeps>): HandlerDeps {
  return {
    equipmentRepo: new InMemoryEquipmentRepo(new Set(['EQ-001'])),
    commissioningRepo: new InMemoryCommissioningRepo(),
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGenerator: { next: () => 'rec-fixed-id' },
    ...overrides,
  };
}

const validRequest = {
  equipmentId: 'EQ-001',
  commissioningNo: 'CM-2024-0001',
  operatorId: 'OP-9',
  commissionedAt: '2024-05-01T09:30:00.000Z',
  status: 'PASSED' as const,
  remark: 'all checks passed',
  idempotencyKey: 'idem-abc-1',
};

describe('equipment.recordCommissioning', () => {
  let deps: HandlerDeps;

  beforeEach(() => {
    deps = makeDeps();
  });

  it('records a commissioning successfully (normal path)', async () => {
    const result = await recordCommissioning(validRequest, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.code).toBe('CREATED');
    expect(result.value.record.id).toBe('rec-fixed-id');
    expect(result.value.record.equipmentId).toBe('EQ-001');
    expect(result.value.record.status).toBe('PASSED');
    expect(result.value.record.remark).toBe('all checks passed');
    expect(result.value.record.createdAt).toBe('2024-05-01T10:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const result = await recordCommissioning(
      { equipmentId: '', commissioningNo: 'CM-1', status: 'UNKNOWN' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    const fields = (result.error.details?.fields ?? []) as string[];
    expect(fields).toContain('equipmentId');
    expect(fields).toContain('operatorId');
    expect(fields).toContain('commissionedAt');
    expect(fields).toContain('status');
    expect(fields).toContain('idempotencyKey');
  });

  it('is idempotent on repeated submission with same idempotencyKey', async () => {
    const first = await recordCommissioning(validRequest, deps);
    expect(first.ok).toBe(true);
    const second = await recordCommissioning(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.code).toBe('OK');
    expect(second.value.record.id).toBe(first.value.record.id);
    const repo = deps.commissioningRepo as InMemoryCommissioningRepo;
    expect(repo.insertCalls).toBe(1);
  });

  it('returns EQUIPMENT_NOT_FOUND for unknown equipment', async () => {
    const result = await recordCommissioning(
      { ...validRequest, equipmentId: 'EQ-404', idempotencyKey: 'idem-x' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('EQUIPMENT_NOT_FOUND');
  });

  it('returns DUPLICATE_COMMISSIONING_NO for reused commissioningNo', async () => {
    const first = await recordCommissioning(validRequest, deps);
    expect(first.ok).toBe(true);
    const second = await recordCommissioning(
      { ...validRequest, idempotencyKey: 'idem-other' },
      deps,
    );
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('DUPLICATE_COMMISSIONING_NO');
  });

  it('validateRequest rejects non-object payloads', () => {
    const result = validateRequest(null);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });
});
