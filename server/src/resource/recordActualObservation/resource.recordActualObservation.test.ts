import { describe, expect, it } from 'vitest';
import {
  InMemoryActualObservationRepo,
  ResourceObservationError,
  handler,
  recordActualObservation,
  validateInput,
  type RecordActualObservationDeps,
} from './resource.recordActualObservation.handler.js';

function makeDeps(): RecordActualObservationDeps {
  let counter = 0;
  return {
    repo: new InMemoryActualObservationRepo(),
    now: () => new Date('2024-06-01T00:00:00.000Z'),
    newId: () => `obs-${++counter}`,
  };
}

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    projectId: 'project-1',
    resourceId: 'resource-1',
    resourceKind: 'equipment',
    observedAt: '2024-05-31T08:30:00.000Z',
    quantity: 12.5,
    unit: 'hour',
    source: 'field-survey',
    note: 'excavator usage',
    idempotencyKey: 'idem-1',
    operatorId: 'user-1',
    ...overrides,
  };
}

describe('resource.recordActualObservation', () => {
  it('records a valid observation (happy path)', async () => {
    const deps = makeDeps();
    const result = await recordActualObservation(validInput(), deps);

    expect(result.idempotentReplay).toBe(false);
    expect(result.observation.observationId).toBe('obs-1');
    expect(result.observation.tenantId).toBe('tenant-1');
    expect(result.observation.quantity).toBe(12.5);
    expect(result.observation.unit).toBe('hour');
    expect(result.observation.note).toBe('excavator usage');
    expect(result.observation.createdAt).toBe('2024-06-01T00:00:00.000Z');

    const resp = await handler(validInput({ idempotencyKey: 'idem-2' }), deps);
    expect(resp.status).toBe(201);
    expect(resp.body.ok).toBe(true);
  });

  it('rejects invalid parameters with proper error codes', async () => {
    const deps = makeDeps();

    await expect(recordActualObservation(validInput({ quantity: -1 }), deps)).rejects.toMatchObject({
      code: 'INVALID_QUANTITY',
    });
    await expect(recordActualObservation(validInput({ quantity: 'ten' }), deps)).rejects.toMatchObject({
      code: 'INVALID_QUANTITY',
    });
    await expect(recordActualObservation(validInput({ resourceKind: 'unknown' }), deps)).rejects.toMatchObject({
      code: 'INVALID_RESOURCE_KIND',
    });
    await expect(recordActualObservation(validInput({ observedAt: 'not-a-date' }), deps)).rejects.toMatchObject({
      code: 'INVALID_TIMESTAMP',
    });
    await expect(recordActualObservation(validInput({ tenantId: '' }), deps)).rejects.toMatchObject({
      code: 'MISSING_FIELD',
    });
    await expect(recordActualObservation(null, deps)).rejects.toBeInstanceOf(ResourceObservationError);

    const resp = await handler(validInput({ unit: '' }), deps);
    expect(resp.status).toBe(400);
    expect(resp.body.ok).toBe(false);
    expect(resp.body.code).toBe('MISSING_FIELD');
  });

  it('is idempotent on duplicate submission and conflicts on payload mismatch', async () => {
    const deps = makeDeps();
    const first = await recordActualObservation(validInput(), deps);
    const second = await recordActualObservation(validInput(), deps);

    expect(second.idempotentReplay).toBe(true);
    expect(second.observation.observationId).toBe(first.observation.observationId);

    const replayResp = await handler(validInput(), deps);
    expect(replayResp.status).toBe(200);
    expect(replayResp.body.idempotentReplay).toBe(true);

    await expect(recordActualObservation(validInput({ quantity: 99 }), deps)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });

    const conflictResp = await handler(validInput({ quantity: 99 }), deps);
    expect(conflictResp.status).toBe(409);
    expect(conflictResp.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('normalizes timestamps and trims string fields during validation', () => {
    const parsed = validateInput(validInput({ observedAt: '2024-05-31T08:30:00Z', tenantId: '  tenant-1  ' }));
    expect(parsed.observedAt).toBe('2024-05-31T08:30:00.000Z');
    expect(parsed.tenantId).toBe('tenant-1');
    expect(parsed.note).toBe('excavator usage');
  });
});
