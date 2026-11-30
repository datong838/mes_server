import { describe, it, expect } from 'vitest';
import {
  createBackup,
  BackupError,
  type BackupDeps,
  type BackupManifest,
  type BackupReceipt,
  type ControlPlaneSnapshot,
  type ObjectFileRecord,
  type ShardSnapshot,
} from './backup.js';
import {
  restoreBackup,
  openTenantWritesAfterRestore,
  RestoreError,
  type RestoreDeps,
  type RestoreState,
} from './restore.js';

interface Harness {
  deps: BackupDeps;
  manifests: BackupManifest[];
  receipts: Map<string, BackupReceipt>;
}

function makeBackupHarness(opts?: { aligned?: boolean }): Harness {
  const manifests: BackupManifest[] = [];
  const receipts = new Map<string, BackupReceipt>();
  const objectFiles = new Map<string, ObjectFileRecord>([
    ['obj-1', { id: 'obj-1', size: 10, checksum: 'aaa' }],
    ['obj-2', { id: 'obj-2', size: 20, checksum: 'bbb' }],
  ]);
  let counter = 0;

  const deps: BackupDeps = {
    now: () => 1_000,
    newId: () => `backup-${++counter}`,
    readControlPlane: async (restorePoint: number): Promise<ControlPlaneSnapshot> => ({
      epoch: 5,
      restorePoint,
      tenantRoute: { 'tenant-a': 'shard-1', 'tenant-b': 'shard-2' },
      fences: { 'shard-1': 1, 'shard-2': 1 },
    }),
    listShards: async () => ['shard-1', 'shard-2'],
    readShard: async (shardId: string, restorePoint: number): Promise<ShardSnapshot> => ({
      shardId,
      restorePoint: opts?.aligned === false && shardId === 'shard-2' ? restorePoint + 1 : restorePoint,
      fence: 1,
      objectFileIds: shardId === 'shard-1' ? ['obj-1'] : ['obj-2'],
    }),
    readObjectFile: async (id: string) => objectFiles.get(id) ?? null,
    saveManifest: async (m: BackupManifest) => {
      manifests.push(m);
    },
    findReceipt: async (key: string) => receipts.get(key) ?? null,
    saveReceipt: async (r: BackupReceipt) => {
      receipts.set(r.idempotencyKey, r);
    },
  };

  return { deps, manifests, receipts };
}

describe('createBackup', () => {
  it('covers control plane, all shards and object files', async () => {
    const h = makeBackupHarness();
    const receipt = await createBackup(h.deps, { idempotencyKey: 'k1' });

    expect(receipt.replayed).toBe(false);
    expect(h.manifests).toHaveLength(1);
    const manifest = h.manifests[0];
    expect(manifest.controlPlane.epoch).toBe(5);
    expect(manifest.shards.map((s) => s.shardId)).toEqual(['shard-1', 'shard-2']);
    expect(manifest.objectFiles.map((o) => o.id).sort()).toEqual(['obj-1', 'obj-2']);
  });

  it('rejects invalid arguments', async () => {
    const h = makeBackupHarness();
    await expect(createBackup(h.deps, { idempotencyKey: '' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      createBackup(h.deps, { idempotencyKey: 'k', restorePoint: -1 }),
    ).rejects.toBeInstanceOf(BackupError);
  });

  it('is idempotent for repeated submissions', async () => {
    const h = makeBackupHarness();
    const first = await createBackup(h.deps, { idempotencyKey: 'dup' });
    const second = await createBackup(h.deps, { idempotencyKey: 'dup' });

    expect(second.replayed).toBe(true);
    expect(second.backupId).toBe(first.backupId);
    expect(h.manifests).toHaveLength(1);
  });
});

interface RestoreHarness {
  deps: RestoreDeps;
  events: string[];
  states: RestoreState[];
}

function makeRestoreHarness(opts?: { aligned?: boolean }): RestoreHarness {
  const events: string[] = [];
  const states: RestoreState[] = [];
  const deps: RestoreDeps = {
    now: () => 2_000,
    allocateEpoch: async (previous: number) => previous + 1,
    blockAllWrites: async (backupId: string) => {
      events.push(`block:${backupId}`);
    },
    reconcile: async () => {
      events.push('reconcile');
      return { aligned: opts?.aligned !== false };
    },
    rebuildProjections: async () => {
      events.push('rebuild');
    },
    applyEpoch: async (epoch: number) => {
      events.push(`applyEpoch:${epoch}`);
    },
    setTenantRouteStatus: async (tenantId: string, status: 'active' | 'blocked') => {
      events.push(`route:${tenantId}:${status}`);
    },
    openTenantWrites: async (tenantId: string, epoch: number) => {
      events.push(`open:${tenantId}:${epoch}`);
    },
    saveState: async (state: RestoreState) => {
      states.push(state);
    },
  };
  return { deps, events, states };
}

function makeManifest(): BackupManifest {
  return {
    backupId: 'backup-1',
    createdAt: 1_000,
    controlPlane: {
      epoch: 5,
      restorePoint: 1_000,
      tenantRoute: { 'tenant-a': 'shard-1', 'tenant-b': 'shard-2' },
      fences: { 'shard-1': 1, 'shard-2': 1 },
    },
    shards: [
      { shardId: 'shard-1', restorePoint: 1_000, fence: 1, objectFileIds: ['obj-1'] },
      { shardId: 'shard-2', restorePoint: 1_000, fence: 1, objectFileIds: ['obj-2'] },
    ],
    objectFiles: [
      { id: 'obj-1', size: 10, checksum: 'aaa' },
      { id: 'obj-2', size: 20, checksum: 'bbb' },
    ],
  };
}

describe('restoreBackup', () => {
  it('runs blocked -> reconcile -> rebuild -> newEpoch -> openWrites in order', async () => {
    const h = makeRestoreHarness();
    const state = await restoreBackup(h.deps, makeManifest());

    expect(state.phase).toBe('done');
    expect(state.restoreEpoch).toBe(6);
    expect(state.openTenants.sort()).toEqual(['tenant-a', 'tenant-b']);

    const phases = h.states.map((s) => s.phase);
    expect(phases).toEqual(['blocked', 'reconcile', 'rebuild', 'newEpoch', 'done']);

    // ordering: block before reconcile before rebuild before applyEpoch before open
    const blockIdx = h.events.indexOf('block:backup-1');
    const reconcileIdx = h.events.indexOf('reconcile');
    const rebuildIdx = h.events.indexOf('rebuild');
    const epochIdx = h.events.indexOf('applyEpoch:6');
    const openIdx = h.events.findIndex((e) => e.startsWith('open:'));
    expect(blockIdx).toBeLessThan(reconcileIdx);
    expect(reconcileIdx).toBeLessThan(rebuildIdx);
    expect(rebuildIdx).toBeLessThan(epochIdx);
    expect(epochIdx).toBeLessThan(openIdx);
  });

  it('rejects invalid manifest arguments', async () => {
    const h = makeRestoreHarness();
    const bad = { ...makeManifest(), backupId: '' };
    await expect(restoreBackup(h.deps, bad)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('refuses to open writes when restore points are misaligned', async () => {
    const h = makeRestoreHarness({ aligned: false });
    await expect(restoreBackup(h.deps, makeManifest())).rejects.toBeInstanceOf(RestoreError);
    expect(h.events.some((e) => e.startsWith('open:'))).toBe(false);
    expect(h.events.some((e) => e.startsWith('applyEpoch:'))).toBe(false);
  });

  it('does not open writes by only flipping tenant_route to active', async () => {
    const h = makeRestoreHarness();
    const state = await restoreBackup(h.deps, makeManifest());
    const routeEvents = h.events.filter((e) => e.startsWith('route:'));
    const openEvents = h.events.filter((e) => e.startsWith('open:'));
    expect(routeEvents.length).toBe(openEvents.length);
    expect(state.openTenants.length).toBe(2);
  });
});

describe('openTenantWritesAfterRestore', () => {
  it('opens writes for a tenant once epoch is allocated', async () => {
    const h = makeRestoreHarness();
    const state = await restoreBackup(h.deps, makeManifest());
    const partial: RestoreState = { ...state, openTenants: [], blockedTenants: ['tenant-a', 'tenant-b'] };
    const next = await openTenantWritesAfterRestore(h.deps, partial, 'tenant-a');
    expect(next.openTenants).toContain('tenant-a');
    expect(next.blockedTenants).not.toContain('tenant-a');
  });

  it('rejects opening writes in blocked phase', async () => {
    const h = makeRestoreHarness();
    const blocked: RestoreState = {
      backupId: 'backup-1',
      phase: 'blocked',
      previousEpoch: 5,
      restoreEpoch: null,
      openTenants: [],
      blockedTenants: ['tenant-a'],
      restorePointsAligned: false,
    };
    await expect(openTenantWritesAfterRestore(h.deps, blocked, 'tenant-a')).rejects.toMatchObject({
      code: 'INVALID_PHASE',
    });
  });

  it('is idempotent when tenant writes already open', async () => {
    const h = makeRestoreHarness();
    const state = await restoreBackup(h.deps, makeManifest());
    const before = h.events.length;
    const next = await openTenantWritesAfterRestore(h.deps, state, 'tenant-a');
    expect(next.openTenants).toContain('tenant-a');
    expect(h.events.length).toBe(before);
  });
});
