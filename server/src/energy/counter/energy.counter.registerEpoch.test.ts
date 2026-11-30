import { describe, expect, it } from 'vitest';

import {
  InMemoryEpochRepo,
  createRegisterEpochHandler,
  type RegisterEpochResponse,
} from './energy.counter.registerEpoch.handler.js';

const METER = 'meter-001';

function makeHandler() {
  const repo = new InMemoryEpochRepo([METER]);
  let seq = 0;
  const handler = createRegisterEpochHandler({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `epoch-${++seq}`,
  });
  return { handler, repo };
}

function validRequest(overrides: Record<string, unknown> = {}) {
  return {
    meterId: METER,
    epochStart: '2024-01-01T00:00:00.000Z',
    epochEnd: '2024-01-01T01:00:00.000Z',
    readingWh: 1500,
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('energy.counter.registerEpoch', () => {
  it('registers a new epoch on the happy path', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const value: RegisterEpochResponse = result.value;
    expect(value.epochId).toBe('epoch-1');
    expect(value.meterId).toBe(METER);
    expect(value.readingWh).toBe(1500);
    expect(value.idempotentReplay).toBe(false);
    expect(value.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();

    const missingMeter = await handler.handle(validRequest({ meterId: '' }));
    expect(missingMeter.ok).toBe(false);
    if (!missingMeter.ok) expect(missingMeter.error.code).toBe('INVALID_ARGUMENT');

    const badReading = await handler.handle(validRequest({ readingWh: -5 }));
    expect(badReading.ok).toBe(false);
    if (!badReading.ok) expect(badReading.error.code).toBe('INVALID_ARGUMENT');

    const badWindow = await handler.handle(
      validRequest({ epochStart: '2024-01-01T02:00:00.000Z', epochEnd: '2024-01-01T01:00:00.000Z' }),
    );
    expect(badWindow.ok).toBe(false);
    if (!badWindow.ok) expect(badWindow.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler } = makeHandler();

    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler.handle(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.epochId).toBe(first.value.epochId);
    expect(second.value.idempotentReplay).toBe(true);
  });

  it('rejects epochs that overlap a previously registered epoch', async () => {
    const { handler } = makeHandler();

    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);

    const overlapping = await handler.handle(
      validRequest({
        epochStart: '2024-01-01T00:30:00.000Z',
        epochEnd: '2024-01-01T01:30:00.000Z',
        idempotencyKey: 'idem-2',
      }),
    );
    expect(overlapping.ok).toBe(false);
    if (!overlapping.ok) expect(overlapping.error.code).toBe('EPOCH_OUT_OF_ORDER');
  });

  it('returns METER_NOT_FOUND for unknown meters', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest({ meterId: 'unknown-meter' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('METER_NOT_FOUND');
  });
});
