import { describe, expect, it } from 'vitest';
import {
  createInMemoryChannelRepo,
  isHandlerError,
  retireChannel,
  type EnergyChannelRecord,
  type HandlerError,
  type RetireChannelDeps,
} from './energy.channel.retire.handler.js';

function makeSeed(): EnergyChannelRecord[] {
  return [
    {
      channelId: 'ch-001',
      tenantId: 'tenant-a',
      name: 'Main Grid Channel',
      status: 'active',
      retiredAt: null,
      retireReason: null,
      updatedAt: '2024-01-01T00:00:00.000Z',
    },
    {
      channelId: 'ch-002',
      tenantId: 'tenant-a',
      name: 'Backup Channel',
      status: 'retired',
      retiredAt: '2024-02-01T00:00:00.000Z',
      retireReason: 'decommissioned',
      updatedAt: '2024-02-01T00:00:00.000Z',
    },
  ];
}

function makeDeps(): RetireChannelDeps {
  return {
    repo: createInMemoryChannelRepo(makeSeed()),
    now: () => new Date('2024-03-01T12:00:00.000Z'),
  };
}

describe('energy.channel.retire handler', () => {
  it('retires an active channel (normal path)', async () => {
    const deps = makeDeps();
    const result = await retireChannel(
      { channelId: 'ch-001', tenantId: 'tenant-a', reason: 'end of contract' },
      deps,
    );
    expect(isHandlerError(result)).toBe(false);
    if (isHandlerError(result)) return;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.channelId).toBe('ch-001');
    expect(result.data.status).toBe('retired');
    expect(result.data.retiredAt).toBe('2024-03-01T12:00:00.000Z');
    expect(result.data.retireReason).toBe('end of contract');
    expect(result.data.idempotent).toBe(false);

    const stored = await deps.repo.findById('tenant-a', 'ch-001');
    expect(stored?.status).toBe('retired');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const missingChannel = await retireChannel({ tenantId: 'tenant-a' }, deps);
    expect(missingChannel.ok).toBe(false);
    if (missingChannel.ok) return;
    expect(missingChannel.error.code).toBe('INVALID_ARGUMENT');

    const missingTenant = await retireChannel({ channelId: 'ch-001' }, deps);
    expect(missingTenant.ok).toBe(false);
    if (missingTenant.ok) return;
    expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');

    const badBody = await retireChannel('not-an-object', deps);
    expect(badBody.ok).toBe(false);
    if (badBody.ok) return;
    expect(badBody.error.code).toBe('INVALID_ARGUMENT');

    const badReason = await retireChannel(
      { channelId: 'ch-001', tenantId: 'tenant-a', reason: 42 },
      deps,
    );
    expect(badReason.ok).toBe(false);
    if (badReason.ok) return;
    expect(badReason.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated retire submissions', async () => {
    const deps = makeDeps();
    const first = await retireChannel(
      { channelId: 'ch-001', tenantId: 'tenant-a', reason: 'first' },
      deps,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotent).toBe(false);

    const second = await retireChannel(
      { channelId: 'ch-001', tenantId: 'tenant-a', reason: 'second' },
      deps,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.status).toBe('retired');
    expect(second.data.retiredAt).toBe(first.data.retiredAt);
    expect(second.data.retireReason).toBe('first');
  });

  it('returns CHANNEL_NOT_FOUND for unknown channel', async () => {
    const deps = makeDeps();
    const result = await retireChannel(
      { channelId: 'ch-999', tenantId: 'tenant-a' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CHANNEL_NOT_FOUND');
  });

  it('narrows HandlerError via generic type guard', () => {
    const err: HandlerError = { code: 'INVALID_ARGUMENT', message: 'bad' };
    const other = { foo: 'bar' };
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError(other)).toBe(false);
    expect(isHandlerError(null)).toBe(false);
  });
});
