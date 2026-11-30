import { describe, expect, it } from 'vitest';
import {
  InMemoryProductionResourceRepo,
  createRegisterHandler,
  registerProductionResource,
  validateRegisterRequest,
  type RegisterDeps,
} from './productionResource.register.handler.js';

function makeDeps(): RegisterDeps {
  let seq = 0;
  return {
    repo: new InMemoryProductionResourceRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `res-${++seq}`,
  };
}

const validBody = {
  tenantId: 'tenant-1',
  code: 'MCH-001',
  name: 'CNC Machine 1',
  kind: 'machine',
  capacityPerHour: 12.5,
  workshopId: 'ws-1',
  requestId: 'req-1',
};

describe('productionResource.register', () => {
  it('registers a valid production resource (happy path)', async () => {
    const deps = makeDeps();
    const result = await registerProductionResource(validBody, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.resource.id).toBe('res-1');
    expect(result.value.resource.code).toBe('MCH-001');
    expect(result.value.resource.enabled).toBe(true);
    expect(result.value.resource.createdAt).toBe('2024-01-01T00:00:00.000Z');

    const handler = createRegisterHandler(deps);
    const resp = await handler({
      body: { ...validBody, code: 'MCH-002', requestId: 'req-2' },
    });
    expect(resp.status).toBe(201);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    const missingCode = await registerProductionResource(
      { ...validBody, code: '' },
      deps,
    );
    expect(missingCode.ok).toBe(false);
    if (!missingCode.ok) {
      expect(missingCode.error.code).toBe('INVALID_ARGUMENT');
      expect(missingCode.error.details?.field).toBe('code');
    }

    const badKind = await registerProductionResource(
      { ...validBody, kind: 'unknown' },
      deps,
    );
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) {
      expect(badKind.error.code).toBe('INVALID_ARGUMENT');
      expect(badKind.error.details?.field).toBe('kind');
    }

    const badCapacity = await registerProductionResource(
      { ...validBody, capacityPerHour: -1 },
      deps,
    );
    expect(badCapacity.ok).toBe(false);
    if (!badCapacity.ok) {
      expect(badCapacity.error.code).toBe('INVALID_ARGUMENT');
      expect(badCapacity.error.details?.field).toBe('capacityPerHour');
    }

    const notObject = validateRegisterRequest(null);
    expect(notObject.ok).toBe(false);

    const handler = createRegisterHandler(deps);
    const resp = await handler({ body: { ...validBody, workshopId: '' } });
    expect(resp.status).toBe(400);
  });

  it('is idempotent on repeated submission with same requestId', async () => {
    const deps = makeDeps();
    const first = await registerProductionResource(validBody, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await registerProductionResource(validBody, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.resource.id).toBe(first.value.resource.id);

    const handler = createRegisterHandler(deps);
    const resp = await handler({ body: validBody });
    expect(resp.status).toBe(200);
  });

  it('rejects duplicate code with a different requestId', async () => {
    const deps = makeDeps();
    const first = await registerProductionResource(validBody, deps);
    expect(first.ok).toBe(true);

    const dup = await registerProductionResource(
      { ...validBody, requestId: 'req-other' },
      deps,
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error.code).toBe('DUPLICATE_RESOURCE');
    }

    const handler = createRegisterHandler(deps);
    const resp = await handler({
      body: { ...validBody, requestId: 'req-other-2' },
    });
    expect(resp.status).toBe(409);
  });
});
