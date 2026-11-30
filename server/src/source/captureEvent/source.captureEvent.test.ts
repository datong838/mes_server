import { describe, expect, it } from 'vitest';
import {
  InMemoryCaptureEventRepo,
  captureEvent,
  createCaptureEventHandler,
  validateCaptureEventRequest,
  type CaptureEventRequest,
} from './source.captureEvent.handler.js';

function baseRequest(overrides: Partial<CaptureEventRequest> = {}): CaptureEventRequest {
  return {
    tenantId: 'tenant-1',
    sourceType: 'web',
    sourceId: 'src-1',
    eventType: 'page_view',
    payload: { path: '/home' },
    occurredAt: '2024-01-01T00:00:00.000Z',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function fixedDeps() {
  const repo = new InMemoryCaptureEventRepo();
  let counter = 0;
  return {
    repo,
    now: () => new Date('2024-01-02T00:00:00.000Z'),
    newId: () => `evt-${++counter}`,
  };
}

describe('source.captureEvent', () => {
  it('captures a valid event (normal path)', async () => {
    const deps = fixedDeps();
    const result = await captureEvent(baseRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.eventId).toBe('evt-1');
    expect(result.value.tenantId).toBe('tenant-1');
    expect(result.value.sourceType).toBe('web');
    expect(result.value.eventType).toBe('page_view');
    expect(result.value.capturedAt).toBe('2024-01-02T00:00:00.000Z');
    expect(result.value.duplicate).toBe(false);
  });

  it('rejects invalid parameters with error codes', async () => {
    const deps = fixedDeps();

    const notObject = await captureEvent('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const missing = await captureEvent({ tenantId: 'tenant-1' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('MISSING_FIELD');

    const badSource = await captureEvent(baseRequest({ sourceType: 'fax' as never }), deps);
    expect(badSource.ok).toBe(false);
    if (!badSource.ok) expect(badSource.error.code).toBe('INVALID_SOURCE_TYPE');

    const badTs = await captureEvent(baseRequest({ occurredAt: 'not-a-date' }), deps);
    expect(badTs.ok).toBe(false);
    if (!badTs.ok) expect(badTs.error.code).toBe('INVALID_TIMESTAMP');

    const badPayload = await captureEvent(baseRequest({ payload: [] as never }), deps);
    expect(badPayload.ok).toBe(false);
    if (!badPayload.ok) expect(badPayload.error.code).toBe('INVALID_PAYLOAD');
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = fixedDeps();
    const first = await captureEvent(baseRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await captureEvent(baseRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.eventId).toBe(first.value.eventId);
    expect(second.value.duplicate).toBe(true);
    expect(second.value.capturedAt).toBe(first.value.capturedAt);
  });

  it('validates request shape directly and via handler factory', async () => {
    const validated = validateCaptureEventRequest(baseRequest());
    expect(validated.ok).toBe(true);

    const handler = createCaptureEventHandler(fixedDeps());
    const result = await handler.handle(baseRequest({ idempotencyKey: 'idem-handler' }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.idempotencyKey).toBe('idem-handler');
  });
});
