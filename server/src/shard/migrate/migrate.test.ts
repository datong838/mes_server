import { describe, expect, it } from 'vitest';
import {
  MigrateError,
  migrate,
  rollback,
  validateInput,
  type FenceHandle,
  type FenceService,
  type MigrationRecord,
  type MigrationRepo,
  type MigrateDeps,
  type VerificationResult,
  type Verifier,
} from './migrate.js';
import {
  InvalidTransitionError,
  assertTransition,
  canTransition,
  isTerminal,
  type MigrationState,
} from './state-machine.js';

interface Harness {
  deps: MigrateDeps;
  repo: InMemoryRepo;
  fence: InMemoryFence;
  verifier: StubVerifier;
}

class InMemoryRepo implements MigrationRepo {
  readonly migrations = new Map<string, MigrationRecord>();
  readonly evidence: Array<{ migrationId: string; step: MigrationState; detail: string; at: string }> = [];
  readonly locks = new Set<string>();
  readonly routes = new Map<string, { shard: string; epoch: number }>();
  casCalls = 0;

  async acquireScopeLock(tenantId: string): Promise<boolean> {
    if (this.locks.has(tenantId)) return false;
    this.locks.add(tenantId);
    return true;
  }
  async releaseScopeLock(tenantId: string): Promise<void> {
    this.locks.delete(tenantId);
  }
  async getMigration(migrationId: string): Promise<MigrationRecord | null> {
    return this.migrations.get(migrationId) ?? null;
  }
  async findActiveByTenant(tenantId: string): Promise<MigrationRecord | null> {
    for (const m of this.migrations.values()) {
      if (m.tenantId === tenantId && m.state !== 'completed' && m.state !== 'rolled_back') {
        return m;
      }
    }
    return null;
  }
  async saveMigration(record: MigrationRecord): Promise<void> {
    this.migrations.set(record.migrationId, { ...record });
  }
  async casSwitchRoute(input: {
    tenantId: string;
    fromShard: string;
    toShard: string;
    expectedEpoch: number;
    newEpoch: number;
  }): Promise<boolean> {
    this.casCalls += 1;
    const current = this.routes.get(input.tenantId);
    if (current && current.epoch !== input.expectedEpoch) return false;
    this.routes.set(input.tenantId, { shard: input.toShard, epoch: input.newEpoch });
    return true;
  }
  async appendEvidence(input: {
    migrationId: string;
    step: MigrationState;
    detail: string;
    at: string;
  }): Promise<void> {
    this.evidence.push({ ...input });
  }
}

class InMemoryFence implements FenceService {
  barrierEngaged = false;
  openOldTx = false;
  released: string[] = [];
  async acquireExclusive(tenantId: string): Promise<FenceHandle> {
    return { fenceId: `fence-${tenantId}`, tenantId, exclusive: true, released: false };
  }
  async engageBarrier(_handle: FenceHandle): Promise<void> {
    this.barrierEngaged = true;
  }
  async hasOpenOldTransactions(_tenantId: string): Promise<boolean> {
    return this.openOldTx;
  }
  async release(handle: FenceHandle): Promise<void> {
    this.released.push(handle.fenceId);
  }
}

class StubVerifier implements Verifier {
  result: VerificationResult = {
    ok: true,
    source: { rows: 10, checksum: 'abc', businessTotal: 1000 },
    target: { rows: 10, checksum: 'abc', businessTotal: 1000 },
  };
  async verify(): Promise<VerificationResult> {
    return this.result;
  }
}

function makeHarness(): Harness {
  const repo = new InMemoryRepo();
  const fence = new InMemoryFence();
  const verifier = new StubVerifier();
  let seq = 0;
  const deps: MigrateDeps = {
    repo,
    fence,
    verifier,
    newId: () => `mig-${++seq}`,
    now: () => '2024-01-01T00:00:00.000Z',
  };
  return { deps, repo, fence, verifier };
}

const validInput = { tenantId: 'tenant-1', fromShard: 'shard-a', toShard: 'shard-b' };

describe('state-machine', () => {
  it('walks the happy path and rejects illegal jumps', () => {
    const path: MigrationState[] = [
      'planned',
      'copying',
      'catching_up',
      'quiescing',
      'verified',
      'cutover',
      'observing',
      'completed',
    ];
    for (let i = 0; i < path.length - 1; i += 1) {
      expect(canTransition(path[i], path[i + 1])).toBe(true);
      expect(assertTransition(path[i], path[i + 1])).toBe(path[i + 1]);
    }
    expect(isTerminal('completed')).toBe(true);
    expect(() => assertTransition('planned', 'completed')).toThrow(InvalidTransitionError);
  });

  it('supports failure and rollback transitions', () => {
    expect(canTransition('copying', 'failed')).toBe(true);
    expect(canTransition('failed', 'rollback_pending')).toBe(true);
    expect(canTransition('rollback_pending', 'rolled_back')).toBe(true);
    expect(canTransition('rollback_pending', 'failed')).toBe(true);
    expect(canTransition('completed', 'failed')).toBe(false);
  });
});

describe('validateInput', () => {
  it('accepts a valid input', () => {
    const out = validateInput(validInput);
    expect(out.tenantId).toBe('tenant-1');
    expect(out.fromShard).toBe('shard-a');
    expect(out.toShard).toBe('shard-b');
  });

  it('rejects invalid arguments', () => {
    expect(() => validateInput(null)).toThrow(MigrateError);
    expect(() => validateInput({ ...validInput, tenantId: '' })).toThrow(/tenantId/);
    expect(() => validateInput({ ...validInput, toShard: 'shard-a' })).toThrow(/differ/);
    expect(() => validateInput({ ...validInput, targetEpoch: -1 })).toThrow(/targetEpoch/);
  });
});

describe('migrate', () => {
  it('runs the full happy path and cuts over via CAS', async () => {
    const h = makeHarness();
    const out = await migrate(h.deps, validInput);
    expect(out.state).toBe('completed');
    expect(out.routeCutover).toBe(true);
    expect(out.writeBlocked).toBe(true);
    expect(h.fence.barrierEngaged).toBe(true);
    expect(h.repo.casCalls).toBe(1);
    expect(h.repo.routes.get('tenant-1')?.shard).toBe('shard-b');
    expect(h.repo.locks.has('tenant-1')).toBe(false);
    expect(h.fence.released.length).toBe(1);
    const steps = h.repo.evidence.map((e) => e.step);
    expect(steps).toEqual([
      'planned',
      'copying',
      'catching_up',
      'quiescing',
      'verified',
      'cutover',
      'observing',
      'completed',
    ]);
  });

  it('rejects invalid input before touching the repo', async () => {
    const h = makeHarness();
    await expect(migrate(h.deps, { tenantId: 'tenant-1' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(h.repo.migrations.size).toBe(0);
  });

  it('blocks a second concurrent migration for the same tenant', async () => {
    const h = makeHarness();
    h.repo.locks.add('tenant-1');
    await expect(migrate(h.deps, validInput)).rejects.toMatchObject({
      code: 'MIGRATION_IN_PROGRESS',
    });
  });

  it('fails verification when counts mismatch and does not cut over', async () => {
    const h = makeHarness();
    h.verifier.result = {
      ok: true,
      source: { rows: 10, checksum: 'abc', businessTotal: 1000 },
      target: { rows: 9, checksum: 'abc', businessTotal: 1000 },
    };
    await expect(migrate(h.deps, validInput)).rejects.toMatchObject({
      code: 'VERIFICATION_FAILED',
    });
    expect(h.repo.casCalls).toBe(0);
    expect(h.repo.routes.has('tenant-1')).toBe(false);
  });

  it('refuses to proceed while old transactions are open', async () => {
    const h = makeHarness();
    h.fence.openOldTx = true;
    await expect(migrate(h.deps, validInput)).rejects.toMatchObject({
      code: 'OLD_TX_STILL_OPEN',
    });
    expect(h.repo.casCalls).toBe(0);
  });
});

describe('rollback', () => {
  it('moves a failed migration to rolled_back', async () => {
    const h = makeHarness();
    h.verifier.result = {
      ok: false,
      reason: 'checksum mismatch',
      source: { rows: 1, checksum: 'a', businessTotal: 1 },
      target: { rows: 1, checksum: 'b', businessTotal: 1 },
    };
    await expect(migrate(h.deps, validInput)).rejects.toMatchObject({
      code: 'VERIFICATION_FAILED',
    });
    const record = [...h.repo.migrations.values()][0];
    expect(record.state).toBe('quiescing');
    const rolled = await rollback(h.deps, record.migrationId);
    expect(rolled.state).toBe('rolled_back');
    expect(isTerminal(rolled.state)).toBe(true);
  });

  it('rejects rollback of an unknown migration', async () => {
    const h = makeHarness();
    await expect(rollback(h.deps, 'missing')).rejects.toMatchObject({
      code: 'MIGRATION_NOT_FOUND',
    });
  });

  it('rejects rollback of a completed migration', async () => {
    const h = makeHarness();
    const out = await migrate(h.deps, validInput);
    await expect(rollback(h.deps, out.migrationId)).rejects.toMatchObject({
      code: 'MIGRATION_INVALID_TRANSITION',
    });
  });
});
