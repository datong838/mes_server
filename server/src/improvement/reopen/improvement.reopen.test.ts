import { describe, expect, it } from 'vitest';
import {
  ImprovementReopenHandler,
  InMemoryImprovementRepo,
  type ImprovementRecord,
} from './improvement.reopen.handler.js';

function seedRecord(overrides: Partial<ImprovementRecord> = {}): ImprovementRecord {
  return {
    id: 'imp-1',
    tenantId: 'tenant-a',
    status: 'resolved',
    reopenCount: 0,
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    lastReopenReason: null,
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-a',
    improvementId: 'imp-1',
    reason: 'issue still reproduces',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('improvement.reopen handler', () => {
  it('reopens a resolved improvement (happy path)', async () => {
    const repo = new InMemoryImprovementRepo();
    repo.seed(seedRecord());
    const handler = new ImprovementReopenHandler(repo);

    const res = await handler.handle(validRequest(), { requestId: 'req-1' });
    expect(res.status).toBe(201);
    const body = res.body as Record<string, unknown>;
    expect(body.status).toBe('reopened');
    expect(body.reopenCount).toBe(1);
    expect(body.version).toBe(2);
    expect(body.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant-a', 'imp-1');
    expect(stored?.status).toBe('reopened');
    expect(stored?.lastReopenReason).toBe('issue still reproduces');
  });

  it('rejects invalid arguments with 400', async () => {
    const repo = new InMemoryImprovementRepo();
    repo.seed(seedRecord());
    const handler = new ImprovementReopenHandler(repo);

    const missingReason = await handler.handle(validRequest({ reason: '   ' }));
    expect(missingReason.status).toBe(400);
    expect((missingReason.body as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler.handle(validRequest({ expectedVersion: -1 }));
    expect(badVersion.status).toBe(400);

    const notObject = await handler.handle('nope');
    expect(notObject.status).toBe(400);
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = new InMemoryImprovementRepo();
    repo.seed(seedRecord());
    const handler = new ImprovementReopenHandler(repo);

    const first = await handler.handle(validRequest());
    expect(first.status).toBe(201);

    const second = await handler.handle(validRequest());
    expect(second.status).toBe(200);
    const body = second.body as Record<string, unknown>;
    expect(body.idempotentReplay).toBe(true);
    expect(body.reopenCount).toBe(1);
    expect(body.version).toBe(2);

    const stored = await repo.findById('tenant-a', 'imp-1');
    expect(stored?.reopenCount).toBe(1);
  });

  it('returns 404 for unknown improvement and 409 for invalid state', async () => {
    const repo = new InMemoryImprovementRepo();
    repo.seed(seedRecord({ id: 'imp-open', status: 'open' }));
    const handler = new ImprovementReopenHandler(repo);

    const notFound = await handler.handle(validRequest({ improvementId: 'missing' }));
    expect(notFound.status).toBe(404);

    const invalidState = await handler.handle(validRequest({ improvementId: 'imp-open' }));
    expect(invalidState.status).toBe(409);
    expect((invalidState.body as { error: { code: string } }).error.code).toBe('INVALID_STATE');
  });
});
