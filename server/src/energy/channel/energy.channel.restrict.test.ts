import { describe, expect, it } from 'vitest';
import {
  InMemoryChannelRepo,
  restrictChannel,
  type ChannelRecord,
  type RestrictDeps,
} from './energy.channel.restrict.handler.js';

function seedChannel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
  return {
    channelId: 'ch-001',
    status: 'active',
    restrictionId: null,
    reason: null,
    operatorId: null,
    effectiveFrom: null,
    effectiveTo: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: ChannelRecord[] = [seedChannel()]): RestrictDeps {
  let counter = 0;
  return {
    repo: new InMemoryChannelRepo(seed),
    newId: () => `rid-${++counter}`,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
  };
}

describe('energy.channel.restrict', () => {
  it('restricts an active channel (happy path)', async () => {
    const deps = makeDeps();
    const result = await restrictChannel(
      {
        channelId: 'ch-001',
        reason: 'compliance hold',
        operatorId: 'op-9',
      },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.channelId).toBe('ch-001');
      expect(result.value.status).toBe('restricted');
      expect(result.value.restrictionId).toBe('rid-1');
      expect(result.value.reason).toBe('compliance hold');
      expect(result.value.operatorId).toBe('op-9');
      expect(result.value.effectiveFrom).toBe('2024-06-01T12:00:00.000Z');
      expect(result.value.effectiveTo).toBeNull();
    }
    const stored = await deps.repo.findById('ch-001');
    expect(stored?.status).toBe('restricted');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const missing = await restrictChannel({ channelId: '', reason: 'x', operatorId: 'op' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badDate = await restrictChannel(
      {
        channelId: 'ch-001',
        reason: 'x',
        operatorId: 'op',
        effectiveFrom: 'not-a-date',
      },
      deps,
    );
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await restrictChannel(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent-safe: duplicate restriction is rejected', async () => {
    const deps = makeDeps([seedChannel({ status: 'restricted', restrictionId: 'rid-old' })]);
    const first = await restrictChannel(
      { channelId: 'ch-001', reason: 'again', operatorId: 'op-9' },
      deps,
    );
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error.code).toBe('ALREADY_RESTRICTED');

    const second = await restrictChannel(
      { channelId: 'ch-001', reason: 'again', operatorId: 'op-9' },
      deps,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe('ALREADY_RESTRICTED');
  });

  it('returns CHANNEL_NOT_FOUND for unknown channel', async () => {
    const deps = makeDeps([]);
    const result = await restrictChannel(
      { channelId: 'missing', reason: 'x', operatorId: 'op' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CHANNEL_NOT_FOUND');
  });
});
