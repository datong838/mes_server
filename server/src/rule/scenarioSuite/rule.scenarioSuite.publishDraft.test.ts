import { describe, expect, it } from 'vitest';
import {
  InMemoryScenarioSuiteRepo,
  createPublishDraftHandler,
  type ScenarioSuiteRecord,
} from './rule.scenarioSuite.publishDraft.handler.js';

function seedSuite(overrides: Partial<ScenarioSuiteRecord> = {}): ScenarioSuiteRecord {
  return {
    scenarioSuiteId: 'suite-1',
    draftVersion: 3,
    publishedVersion: 0,
    status: 'draft',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: ScenarioSuiteRecord[] = [seedSuite()]) {
  const repo = new InMemoryScenarioSuiteRepo(seed);
  let counter = 0;
  const handler = createPublishDraftHandler({
    repo,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  });
  return { repo, handler };
}

describe('rule.scenarioSuite.publishDraft', () => {
  it('publishes a draft successfully (normal path)', async () => {
    const { repo, handler } = buildHandler();
    const res = await handler({
      scenarioSuiteId: 'suite-1',
      draftVersion: 3,
      idempotencyKey: 'idem-1',
      operatorId: 'user-1',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.publishedVersion).toBe(3);
    expect(res.data.receiptId).toBe('receipt-1');
    expect(res.data.publishedAt).toBe('2024-06-01T12:00:00.000Z');

    const stored = await repo.findById('suite-1');
    expect(stored?.status).toBe('published');
    expect(stored?.publishedVersion).toBe(3);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler();

    const missing = await handler({ scenarioSuiteId: 'suite-1', idempotencyKey: 'idem-x' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler({
      scenarioSuiteId: 'suite-1',
      draftVersion: -1,
      idempotencyKey: 'idem-y',
    });
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) return;
    expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const { handler } = buildHandler();
    const payload = { scenarioSuiteId: 'suite-1', draftVersion: 3, idempotencyKey: 'idem-dup' };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.resultKind).toBe('published');

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.resultKind).toBe('already_published');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.publishedVersion).toBe(first.data.publishedVersion);
  });

  it('returns NOT_FOUND for unknown suite and VERSION_CONFLICT for stale draft', async () => {
    const { handler } = buildHandler();

    const notFound = await handler({
      scenarioSuiteId: 'missing',
      draftVersion: 1,
      idempotencyKey: 'idem-nf',
    });
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.error.code).toBe('NOT_FOUND');

    const conflict = await handler({
      scenarioSuiteId: 'suite-1',
      draftVersion: 99,
      idempotencyKey: 'idem-conflict',
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('VERSION_CONFLICT');
  });
});
