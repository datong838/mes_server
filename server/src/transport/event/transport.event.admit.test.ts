import { describe, expect, it } from 'vitest';
import {
  createInMemoryTransportEventRepo,
  createTransportEventAdmitHandler,
  type TransportEventAdmitRequest,
} from './transport.event.admit.handler.js';

function baseRequest(
  overrides: Partial<TransportEventAdmitRequest> = {},
): TransportEventAdmitRequest {
  return {
    tenantId: 'tenant-1',
    shipmentId: 'ship-1',
    eventKind: 'pickup',
    occurredAt: '2024-05-01T10:00:00.000Z',
    locationCode: 'WH-01',
    payload: { driver: 'd-1' },
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function makeHandler() {
  const repo = createInMemoryTransportEventRepo();
  let counter = 0;
  const handler = createTransportEventAdmitHandler({
    repo,
    newId: () => `evt-${++counter}`,
    now: () => new Date('2024-05-01T10:05:00.000Z'),
  });
  return { handler, repo };
}

describe('transport.event.admit handler', () => {
  it('admits a valid event and returns result payload', async () => {
    const { handler } = makeHandler();
    const res = await handler(baseRequest());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.eventId).toBe('evt-1');
      expect(res.data.shipmentId).toBe('ship-1');
      expect(res.data.eventKind).toBe('pickup');
      expect(res.data.duplicate).toBe(false);
      expect(res.data.admittedAt).toBe('2024-05-01T10:05:00.000Z');
    }
  });

  it('rejects invalid arguments with error codes', async () => {
    const { handler } = makeHandler();

    const missingTenant = await handler(baseRequest({ tenantId: '' }));
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe('MISSING_FIELD');
      expect(missingTenant.error.field).toBe('tenantId');
    }

    const badKind = await handler(
      baseRequest({ eventKind: 'unknown' as unknown as TransportEventAdmitRequest['eventKind'] }),
    );
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) {
      expect(badKind.error.code).toBe('INVALID_EVENT_KIND');
    }

    const badTime = await handler(baseRequest({ occurredAt: 'not-a-date' }));
    expect(badTime.ok).toBe(false);
    if (!badTime.ok) {
      expect(badTime.error.code).toBe('INVALID_TIMESTAMP');
    }

    const missingKey = await handler(baseRequest({ idempotencyKey: '' }));
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('MISSING_FIELD');
      expect(missingKey.error.field).toBe('idempotencyKey');
    }
  });

  it('is idempotent on duplicate submission with same idempotency key', async () => {
    const { handler } = makeHandler();
    const first = await handler(baseRequest());
    const second = await handler(baseRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.duplicate).toBe(true);
      expect(second.data.eventId).toBe(first.data.eventId);
      expect(second.data.admittedAt).toBe(first.data.admittedAt);
    }
  });
});
