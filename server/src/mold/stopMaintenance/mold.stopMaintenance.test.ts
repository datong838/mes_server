import { describe, expect, it } from 'vitest';
import {
  createDefaultDeps,
  stopMaintenance,
  type Deps,
  type MaintenanceRecord,
  type MoldRecord,
} from './mold.stopMaintenance.handler.js';

function makeDeps(seedMolds: MoldRecord[] = []): Deps {
  const molds = new Map<string, MoldRecord>();
  for (const m of seedMolds) {
    molds.set(m.moldId, m);
  }
  const maintenanceByKey = new Map<string, MaintenanceRecord>();
  let seq = 0;
  return {
    moldRepo: {
      async findById(moldId: string): Promise<MoldRecord | null> {
        return molds.get(moldId) ?? null;
      },
      async markStopped(moldId: string): Promise<void> {
        const cur = molds.get(moldId);
        if (cur) {
          molds.set(moldId, { moldId: cur.moldId, status: 'STOPPED' });
        }
      },
    },
    maintenanceRepo: {
      async findByIdempotencyKey(key: string): Promise<MaintenanceRecord | null> {
        return maintenanceByKey.get(key) ?? null;
      },
      async insert(record: MaintenanceRecord): Promise<void> {
        maintenanceByKey.set(record.idempotencyKey, record);
      },
    },
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `mnt-${++seq}`,
  };
}

describe('mold.stopMaintenance', () => {
  it('stops an active mold (normal path)', async () => {
    const deps = makeDeps([{ moldId: 'MOLD-1', status: 'ACTIVE' }]);
    const res = await stopMaintenance(
      { moldId: 'MOLD-1', reason: 'scheduled maintenance', operatorId: 'OP-1' },
      deps,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.status).toBe('STOPPED');
      expect(res.value.moldId).toBe('MOLD-1');
      expect(res.value.idempotent).toBe(false);
      expect(res.value.occurredAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([{ moldId: 'MOLD-1', status: 'ACTIVE' }]);
    const res = await stopMaintenance({ moldId: '', reason: '', operatorId: '' }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission', async () => {
    const deps = makeDeps([{ moldId: 'MOLD-1', status: 'ACTIVE' }]);
    const req = {
      moldId: 'MOLD-1',
      reason: 'scheduled maintenance',
      operatorId: 'OP-1',
      idempotencyKey: 'idem-1',
    };
    const first = await stopMaintenance(req, deps);
    const second = await stopMaintenance(req, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.maintenanceId).toBe(first.value.maintenanceId);
      expect(second.value.idempotent).toBe(true);
    }
  });

  it('returns MOLD_NOT_FOUND for unknown mold', async () => {
    const deps = makeDeps([]);
    const res = await stopMaintenance(
      { moldId: 'MOLD-X', reason: 'r', operatorId: 'OP-1' },
      deps,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('MOLD_NOT_FOUND');
    }
  });

  it('default deps factory works end to end', async () => {
    const deps = createDefaultDeps();
    const res = await stopMaintenance(
      { moldId: 'MOLD-9', reason: 'r', operatorId: 'OP-9' },
      deps,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('MOLD_NOT_FOUND');
    }
  });
});
