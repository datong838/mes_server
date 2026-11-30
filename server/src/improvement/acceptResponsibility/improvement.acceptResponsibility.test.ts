import { describe, expect, it } from 'vitest';
import {
  AcceptResponsibilityHandler,
  AcceptResponsibilityService,
  InMemoryIdempotencyStore,
  InMemoryImprovementRepo,
  createAcceptResponsibilityHandler,
  type ImprovementRecord,
} from './improvement.acceptResponsibility.handler.js';

const TENANT = 'tenant-001';
const IMPROVEMENT = 'imp-0001';
const OWNER = 'user-0001';
const IDEMPOTENCY_KEY = 'idem-key-0001';

function seedRecord(overrides: Partial<ImprovementRecord> = {}): ImprovementRecord {
  return {
    id: IMPROVEMENT,
    tenantId: TENANT,
    status: 'OPEN',
    ownerId: null,
    acceptedAt: null,
    version: 1,
    ...overrides,
  };
}

function buildHandler(seed: ImprovementRecord[] = [seedRecord()]): AcceptResponsibilityHandler {
  const repo = new InMemoryImprovementRepo(seed);
  const idempotency = new InMemoryIdempotencyStore();
  const service = new AcceptResponsibilityService({
    repo,
    idempotency,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
  return new AcceptResponsibilityHandler(service);
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: TENANT,
    improvementId: IMPROVEMENT,
    ownerId: OWNER,
    idempotencyKey: IDEMPOTENCY_KEY,
    ...overrides,
  };
}

describe('improvement.acceptResponsibility handler', () => {
  it('accepts responsibility on an OPEN improvement (happy path)', async () => {
    const handler = buildHandler();
    const out = await handler.handle(validBody({ expectedVersion: 1 }), { requestId: 'req-1' });

    expect(out.status).toBe(201);
    const data = out.body.data as Record<string, unknown>;
    expect(data.improvementId).toBe(IMPROVEMENT);
    expect(data.status).toBe('ACCEPTED');
    expect(data.ownerId).toBe(OWNER);
    expect(data.acceptedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(data.version).toBe(2);
    expect(data.idempotentReplay).toBe(false);
    expect(out.body.requestId).toBe('req-1');
  });

  it('rejects invalid arguments with 400 INVALID_ARGUMENT', async () => {
    const handler = buildHandler();

    const missingOwner = await handler.handle(validBody({ ownerId: '' }));
    expect(missingOwner.status).toBe(400);
    expect((missingOwner.body.error as Record<string, unknown>).code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler.handle(validBody({ expectedVersion: -3 }));
    expect(badVersion.status).toBe(400);
    expect((badVersion.body.error as Record<string, unknown>).code).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle('not-an-object');
    expect(notObject.status).toBe(400);
    expect((notObject.body.error as Record<string, unknown>).code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission with the same key', async () => {
    const handler = buildHandler();
    const first = await handler.handle(validBody());
    expect(first.status).toBe(201);

    const second = await handler.handle(validBody());
    expect(second.status).toBe(200);
    const data = second.body.data as Record<string, unknown>;
    expect(data.idempotentReplay).toBe(true);
    expect(data.version).toBe(2);
    expect(data.acceptedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('returns 404 when improvement does not exist', async () => {
    const handler = buildHandler([]);
    const out = await handler.handle(validBody());
    expect(out.status).toBe(404);
    expect((out.body.error as Record<string, unknown>).code).toBe('NOT_FOUND');
  });

  it('returns 409 CONFLICT_STATE when improvement is not OPEN', async () => {
    const handler = buildHandler([seedRecord({ status: 'ACCEPTED', ownerId: OWNER, version: 2 })]);
    const out = await handler.handle(validBody());
    expect(out.status).toBe(409);
    expect((out.body.error as Record<string, unknown>).code).toBe('CONFLICT_STATE');
  });

  it('returns 409 VERSION_CONFLICT on stale expectedVersion', async () => {
    const handler = buildHandler([seedRecord({ version: 5 })]);
    const out = await handler.handle(validBody({ expectedVersion: 1 }));
    expect(out.status).toBe(409);
    expect((out.body.error as Record<string, unknown>).code).toBe('VERSION_CONFLICT');
  });

  it('returns 409 IDEMPOTENCY_CONFLICT when key reused with different payload', async () => {
    const handler = buildHandler();
    const first = await handler.handle(validBody());
    expect(first.status).toBe(201);

    const conflict = await handler.handle(validBody({ ownerId: 'user-9999' }));
    expect(conflict.status).toBe(409);
    expect((conflict.body.error as Record<string, unknown>).code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('factory wires a working handler', async () => {
    const handler = createAcceptResponsibilityHandler({
      repo: new InMemoryImprovementRepo([seedRecord()]),
      idempotency: new InMemoryIdempotencyStore(),
    });
    const out = await handler.handle(validBody());
    expect(out.status).toBe(201);
  });
});
