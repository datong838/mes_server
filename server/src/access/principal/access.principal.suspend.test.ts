import { describe, expect, it } from 'vitest';
import {
  AccessError,
  InMemoryPrincipalRepo,
  SuspendPrincipalHandler,
  SuspendPrincipalService,
  createSuspendPrincipalHandler,
  validateSuspendRequest,
  type PrincipalRecord,
  type SuspendPrincipalResponse,
} from './access.principal.suspend.handler.js';

function seedRecord(overrides: Partial<PrincipalRecord> = {}): PrincipalRecord {
  return {
    principalId: 'p-1',
    tenantId: 't-1',
    status: 'active',
    suspendedAt: null,
    suspendReason: null,
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(record: PrincipalRecord = seedRecord()): {
  handler: SuspendPrincipalHandler;
  repo: InMemoryPrincipalRepo;
} {
  const repo = new InMemoryPrincipalRepo();
  repo.seed(record);
  const service = new SuspendPrincipalService({
    repo,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
    newId: () => 'generated-id',
  });
  return { handler: new SuspendPrincipalHandler(service), repo };
}

describe('access.principal.suspend handler', () => {
  it('suspends an active principal (happy path)', async () => {
    const { handler } = buildHandler();
    const result = await handler.handle({
      tenantId: 't-1',
      principalId: 'p-1',
      reason: 'policy violation',
      expectedVersion: 1,
    });

    expect(result.status).toBe(200);
    const body = result.body as SuspendPrincipalResponse;
    expect(body.status).toBe('suspended');
    expect(body.suspendReason).toBe('policy violation');
    expect(body.version).toBe(2);
    expect(body.suspendedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(body.idempotentReplay).toBe(false);
  });

  it('rejects invalid input with 400', async () => {
    const { handler } = buildHandler();
    const result = await handler.handle({ tenantId: 't-1', principalId: 'p-1' });

    expect(result.status).toBe(400);
    const body = result.body as { code: string; message: string };
    expect(body.code).toBe('INVALID_ARGUMENT');
    expect(body.message).toContain('reason');
  });

  it('replays idempotently for the same idempotencyKey', async () => {
    const { handler } = buildHandler();
    const payload = {
      tenantId: 't-1',
      principalId: 'p-1',
      reason: 'abuse',
      idempotencyKey: 'idem-1',
    };

    const first = await handler.handle(payload);
    expect(first.status).toBe(200);
    const firstBody = first.body as SuspendPrincipalResponse;
    expect(firstBody.idempotentReplay).toBe(false);

    const second = await handler.handle(payload);
    expect(second.status).toBe(200);
    const secondBody = second.body as SuspendPrincipalResponse;
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.version).toBe(firstBody.version);
    expect(secondBody.suspendedAt).toBe(firstBody.suspendedAt);
  });

  it('returns 404 when principal does not exist', async () => {
    const { handler } = buildHandler();
    const result = await handler.handle({
      tenantId: 't-1',
      principalId: 'missing',
      reason: 'x',
    });
    expect(result.status).toBe(404);
    const body = result.body as { code: string };
    expect(body.code).toBe('NOT_FOUND');
  });

  it('returns 409 on version conflict', async () => {
    const { handler } = buildHandler();
    const result = await handler.handle({
      tenantId: 't-1',
      principalId: 'p-1',
      reason: 'x',
      expectedVersion: 99,
    });
    expect(result.status).toBe(409);
    const body = result.body as { code: string };
    expect(body.code).toBe('VERSION_CONFLICT');
  });
});

describe('validateSuspendRequest', () => {
  it('accepts a valid payload', () => {
    const validated = validateSuspendRequest({
      tenantId: 't-1',
      principalId: 'p-1',
      reason: 'r',
      expectedVersion: 3,
      idempotencyKey: 'k',
    });
    expect(validated.tenantId).toBe('t-1');
    expect(validated.expectedVersion).toBe(3);
    expect(validated.idempotencyKey).toBe('k');
  });

  it('throws AccessError for non-object input', () => {
    expect(() => validateSuspendRequest(null)).toThrow(AccessError);
    expect(() => validateSuspendRequest('nope')).toThrow(AccessError);
  });

  it('throws AccessError for bad expectedVersion', () => {
    expect(() =>
      validateSuspendRequest({
        tenantId: 't-1',
        principalId: 'p-1',
        reason: 'r',
        expectedVersion: -1,
      }),
    ).toThrow(AccessError);
  });
});

describe('createSuspendPrincipalHandler', () => {
  it('creates a handler with a default in-memory repo', async () => {
    const handler = createSuspendPrincipalHandler();
    const result = await handler.handle({
      tenantId: 't-1',
      principalId: 'p-1',
      reason: 'r',
    });
    expect(result.status).toBe(404);
  });
});
