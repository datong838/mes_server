import { describe, expect, it } from 'vitest';
import {
  createBindAuthorizedHandler,
  createInMemoryDeps,
  type Deps,
  type DeviceRecord,
} from './device.bindAuthorized.handler.js';

function makeDeps(devices: DeviceRecord[]): Deps {
  const deps = createInMemoryDeps();
  const store = new Map<string, DeviceRecord>();
  for (const d of devices) {
    store.set(d.deviceId, d);
  }
  deps.deviceRepo = {
    async findById(deviceId: string): Promise<DeviceRecord | null> {
      return store.get(deviceId) ?? null;
    },
    async bind(deviceId: string, tenantId: string, authorizedUserId: string, boundAt: string): Promise<void> {
      const current = store.get(deviceId);
      if (!current) {
        throw new Error(`device ${deviceId} missing during bind`);
      }
      store.set(deviceId, { ...current, tenantId, boundUserId: authorizedUserId, boundAt });
    },
  };
  return deps;
}

const baseDevice: DeviceRecord = {
  deviceId: 'dev-001',
  tenantId: 'tenant-001',
  boundUserId: null,
  boundAt: null,
};

describe('device.bindAuthorized', () => {
  it('binds an unbound device successfully', async () => {
    const deps = makeDeps([{ ...baseDevice }]);
    const handler = createBindAuthorizedHandler(deps);
    const result = await handler({
      deviceId: 'dev-001',
      tenantId: 'tenant-001',
      operatorId: 'op-001',
      authorizedUserId: 'user-001',
      requestId: 'req-001',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.deviceId).toBe('dev-001');
      expect(result.data.authorizedUserId).toBe('user-001');
      expect(result.data.status).toBe('bound');
      expect(result.data.boundAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([{ ...baseDevice }]);
    const handler = createBindAuthorizedHandler(deps);
    const result = await handler({
      deviceId: '',
      tenantId: 'tenant-001',
      operatorId: 'op-001',
      authorizedUserId: 'user-001',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for duplicate requestId submissions', async () => {
    const deps = makeDeps([{ ...baseDevice }]);
    const handler = createBindAuthorizedHandler(deps);
    const payload = {
      deviceId: 'dev-001',
      tenantId: 'tenant-001',
      operatorId: 'op-001',
      authorizedUserId: 'user-001',
      requestId: 'req-dup',
    };
    const first = await handler(payload);
    const second = await handler(payload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.bindingId).toBe(first.data.bindingId);
      expect(second.data.boundAt).toBe(first.data.boundAt);
    }
  });

  it('returns DEVICE_NOT_FOUND when device does not exist', async () => {
    const deps = makeDeps([]);
    const handler = createBindAuthorizedHandler(deps);
    const result = await handler({
      deviceId: 'dev-404',
      tenantId: 'tenant-001',
      operatorId: 'op-001',
      authorizedUserId: 'user-001',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('DEVICE_NOT_FOUND');
    }
  });

  it('returns DEVICE_ALREADY_BOUND when bound to another user', async () => {
    const deps = makeDeps([{ ...baseDevice, boundUserId: 'user-999', boundAt: '2023-12-31T00:00:00.000Z' }]);
    const handler = createBindAuthorizedHandler(deps);
    const result = await handler({
      deviceId: 'dev-001',
      tenantId: 'tenant-001',
      operatorId: 'op-001',
      authorizedUserId: 'user-001',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('DEVICE_ALREADY_BOUND');
    }
  });
});
