import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  publishConfiguration,
  type InMemoryStore,
  type PublishConfigurationRequest,
} from './energy.channel.publishConfiguration.handler.js';

function buildStore(): InMemoryStore {
  return {
    channels: new Map([
      ['ch-001', { channelId: 'ch-001', tenantId: 'tenant-a', active: true }],
      ['ch-inactive', { channelId: 'ch-inactive', tenantId: 'tenant-a', active: false }],
    ]),
    configurations: new Map([
      ['cfg-001', { configurationId: 'cfg-001', channelId: 'ch-001', version: 3, payload: { rate: 0.42 } }],
      ['cfg-002', { configurationId: 'cfg-002', channelId: 'ch-001', version: 4, payload: { rate: 0.5 } }],
    ]),
    publishes: new Map(),
  };
}

function baseRequest(overrides?: Partial<PublishConfigurationRequest>): PublishConfigurationRequest {
  return {
    channelId: 'ch-001',
    configurationId: 'cfg-001',
    version: 3,
    payload: { rate: 0.42 },
    operatorId: 'user-1',
    requestId: 'req-001',
    ...overrides,
  };
}

const fixedNow = () => new Date('2024-01-01T00:00:00.000Z');

describe('energy.channel.publishConfiguration', () => {
  it('publishes a configuration successfully', async () => {
    const store = buildStore();
    const deps = createInMemoryDeps(store, { now: fixedNow, newId: () => 'pub-001' });
    const result = await publishConfiguration(deps, baseRequest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.publishId).toBe('pub-001');
      expect(result.value.status).toBe('published');
      expect(result.value.version).toBe(3);
      expect(result.value.publishedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.value.idempotentReplay).toBe(false);
    }
    expect(store.publishes.size).toBe(1);
  });

  it('rejects invalid arguments', async () => {
    const store = buildStore();
    const deps = createInMemoryDeps(store);
    const badVersion = await publishConfiguration(deps, baseRequest({ version: 0 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }
    const badPayload = await publishConfiguration(deps, { ...baseRequest(), payload: 'nope' });
    expect(badPayload.ok).toBe(false);
    if (!badPayload.ok) {
      expect(badPayload.error.code).toBe('INVALID_ARGUMENT');
    }
    const missingChannel = await publishConfiguration(deps, baseRequest({ channelId: 'ch-404' }));
    expect(missingChannel.ok).toBe(false);
    if (!missingChannel.ok) {
      expect(missingChannel.error.code).toBe('CHANNEL_NOT_FOUND');
    }
    expect(store.publishes.size).toBe(0);
  });

  it('is idempotent for duplicate submissions', async () => {
    const store = buildStore();
    const deps = createInMemoryDeps(store, { now: fixedNow, newId: () => 'pub-001' });
    const first = await publishConfiguration(deps, baseRequest());
    expect(first.ok).toBe(true);
    const second = await publishConfiguration(deps, baseRequest());
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.publishId).toBe(first.value.publishId);
      expect(second.value.idempotentReplay).toBe(true);
    }
    expect(store.publishes.size).toBe(1);

    const conflict = await publishConfiguration(deps, baseRequest({ version: 4, configurationId: 'cfg-002' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('supersedes the previous published version', async () => {
    const store = buildStore();
    let seq = 0;
    const deps = createInMemoryDeps(store, { now: fixedNow, newId: () => `pub-${++seq}` });
    const first = await publishConfiguration(deps, baseRequest());
    expect(first.ok).toBe(true);
    const second = await publishConfiguration(
      deps,
      baseRequest({ configurationId: 'cfg-002', version: 4, requestId: 'req-002' }),
    );
    expect(second.ok).toBe(true);
    const old = store.publishes.get('pub-1');
    expect(old?.status).toBe('superseded');
    const latest = store.publishes.get('pub-2');
    expect(latest?.status).toBe('published');
  });
});
