import { describe, expect, it } from 'vitest';
import {
  ShardGuardError,
  guardWrite,
  resolveWriteRoute,
  type AuthContext,
  type ShardGuardDeps,
  type ShardRepo,
  type TenantRoute,
  type TenantWriteFence,
  type WriteTx,
} from './shard.guard.js';

const NODE = 'node-a';

interface Fixture {
  deps: ShardGuardDeps;
  tx: WriteTx;
  auth: AuthContext;
  route: TenantRoute;
  fence: TenantWriteFence;
}

function makeFixture(overrides?: {
  route?: Partial<TenantRoute>;
  fence?: Partial<TenantWriteFence>;
  nodeId?: string;
}): Fixture {
  const route: TenantRoute = {
    tenantId: 'tenant-1',
    shardId: 'shard-01',
    epoch: 7,
    schemaVersion: 'v3',
    ...overrides?.route,
  };
  const fence: TenantWriteFence = {
    tenantId: 'tenant-1',
    state: 'active',
    epoch: 7,
    ownerNodeId: NODE,
    ...overrides?.fence,
  };
  const repo: ShardRepo = {
    async findRoute(tenantId: string): Promise<TenantRoute | null> {
      return route.tenantId === tenantId ? route : null;
    },
    async lockFenceForShare(tenantId: string): Promise<TenantWriteFence | null> {
      return fence.tenantId === tenantId ? fence : null;
    },
  };
  const nodeId = overrides?.nodeId ?? NODE;
  const deps: ShardGuardDeps = { repo, nodeId };
  const tx: WriteTx = { nodeId, repo };
  const auth: AuthContext = { tenantId: 'tenant-1', subjectId: 'user-1' };
  return { deps, tx, auth, route, fence };
}

async function expectGuardError(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ShardGuardError);
    expect((err as ShardGuardError).code).toBe(code);
    return;
  }
  throw new Error(`expected ShardGuardError ${code}`);
}

describe('resolveWriteRoute', () => {
  it('resolves route from authenticated tenant', async () => {
    const { deps, auth } = makeFixture();
    const route = await resolveWriteRoute(deps, auth);
    expect(route.shardId).toBe('shard-01');
    expect(route.epoch).toBe(7);
  });

  it('rejects missing auth context', async () => {
    const { deps } = makeFixture();
    await expectGuardError(resolveWriteRoute(deps, null), 'UNAUTHENTICATED');
  });

  it('rejects malformed tenant id', async () => {
    const { deps } = makeFixture();
    const bad: AuthContext = { tenantId: 'bad tenant!', subjectId: 'u' };
    await expectGuardError(resolveWriteRoute(deps, bad), 'INVALID_TENANT');
  });
});

describe('guardWrite', () => {
  it('allows write when epoch matches and fence is active on this node', async () => {
    const { deps, tx, auth } = makeFixture();
    const decision = await guardWrite(deps, tx, auth, 7);
    expect(decision.tenantId).toBe('tenant-1');
    expect(decision.shardId).toBe('shard-01');
    expect(decision.epoch).toBe(7);
    expect(decision.fenceState).toBe('active');
    expect(decision.nodeId).toBe(NODE);
    expect(typeof decision.writeToken).toBe('string');
    expect(decision.writeToken.length).toBeGreaterThan(0);
  });

  it('rejects stale epoch', async () => {
    const { deps, tx, auth } = makeFixture();
    await expectGuardError(guardWrite(deps, tx, auth, 6), 'EPOCH_STALE');
  });

  it('rejects blocked fence', async () => {
    const { deps, tx, auth } = makeFixture({ fence: { state: 'blocked' } });
    await expectGuardError(guardWrite(deps, tx, auth, 7), 'FENCE_BLOCKED');
  });

  it('rejects fence owned by another node', async () => {
    const { deps, tx, auth } = makeFixture({ fence: { ownerNodeId: 'node-b' } });
    await expectGuardError(guardWrite(deps, tx, auth, 7), 'NOT_FENCE_OWNER');
  });

  it('rejects forged tenant: caller cannot write another tenant route', async () => {
    const { deps, tx } = makeFixture();
    const forged: AuthContext = { tenantId: 'tenant-2', subjectId: 'attacker' };
    await expectGuardError(guardWrite(deps, tx, forged, 7), 'ROUTE_NOT_FOUND');
  });

  it('is idempotent-safe: repeated submissions get distinct write tokens', async () => {
    const { deps, tx, auth } = makeFixture();
    const first = await guardWrite(deps, tx, auth, 7);
    const second = await guardWrite(deps, tx, auth, 7);
    expect(first.writeToken).not.toBe(second.writeToken);
    expect(first.epoch).toBe(second.epoch);
  });
});
