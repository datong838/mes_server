import { describe, expect, it } from 'vitest';
import {
  InMemoryShardControlRepo,
  RouteResolveError,
  buildXudeSeedRepo,
  resolveTenantRoute,
} from './route.resolve.js';

describe('resolveTenantRoute', () => {
  it('resolves the seeded Xude tenant to shard-01 at epoch 1 with an active fence', async () => {
    const repo = buildXudeSeedRepo();
    const route = await resolveTenantRoute({ repo }, 'tenant-xude');

    expect(route.tenantId).toBe('tenant-xude');
    expect(route.tenantCode).toBe('xude');
    expect(route.shardId).toBe('shard-01');
    expect(route.shardName).toBe('shard-01');
    expect(route.databaseName).toBe('mes_shard_01');
    expect(route.routeEpoch).toBe(1);
    expect(route.fenceState).toBe('active');
    expect(route.writable).toBe(true);
  });

  it('rejects an empty tenantId with INVALID_ARGUMENT', async () => {
    const repo = buildXudeSeedRepo();
    await expect(resolveTenantRoute({ repo }, '   ')).rejects.toMatchObject({
      name: 'RouteResolveError',
      code: 'INVALID_ARGUMENT',
    });
  });

  it('rejects an unknown tenant with TENANT_NOT_FOUND', async () => {
    const repo = buildXudeSeedRepo();
    await expect(resolveTenantRoute({ repo }, 'tenant-ghost')).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
    });
  });

  it('is idempotent: repeated resolution returns the same route', async () => {
    const repo = buildXudeSeedRepo();
    const first = await resolveTenantRoute({ repo }, 'tenant-xude');
    const second = await resolveTenantRoute({ repo }, 'tenant-xude');
    expect(second).toEqual(first);
  });

  it('rejects a fence whose epoch does not match the route', async () => {
    const repo = new InMemoryShardControlRepo();
    repo.putShard({
      shardId: 'shard-01',
      shardName: 'shard-01',
      host: '127.0.0.1',
      port: 5432,
      databaseName: 'mes_shard_01',
      role: 'primary',
      status: 'active',
    });
    repo.putTenant({
      tenantId: 'tenant-xude',
      tenantCode: 'xude',
      tenantName: '旭德铝制品',
      status: 'active',
    });
    repo.putRoute({
      tenantId: 'tenant-xude',
      shardId: 'shard-01',
      routeEpoch: 2,
      routeStatus: 'active',
    });
    repo.putWriteFence({
      tenantId: 'tenant-xude',
      shardId: 'shard-01',
      routeEpoch: 1,
      fenceState: 'active',
    });

    const err = await resolveTenantRoute({ repo }, 'tenant-xude').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouteResolveError);
    expect((err as RouteResolveError).code).toBe('FENCE_MISMATCH');
  });
});
