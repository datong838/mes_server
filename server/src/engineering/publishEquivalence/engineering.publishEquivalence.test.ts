import { describe, expect, it } from 'vitest';
import {
  createInMemoryPublishEquivalenceRepo,
  createPublishEquivalenceHandler,
  type PublishEquivalenceDeps,
  type PublishEquivalenceRequest,
} from './engineering.publishEquivalence.handler.js';

function makeDeps(overrides: Partial<PublishEquivalenceDeps> = {}): PublishEquivalenceDeps {
  let counter = 0;
  return {
    repo: createInMemoryPublishEquivalenceRepo(),
    newId: () => `pub-${(counter += 1)}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function validRequest(overrides: Partial<PublishEquivalenceRequest> = {}): PublishEquivalenceRequest {
  return {
    projectId: 'proj-1',
    baselineId: 'base-1',
    items: [
      { itemId: 'i1', sourceRevision: 'r1', targetRevision: 'r1', equivalent: true },
      { itemId: 'i2', sourceRevision: 'r2', targetRevision: 'r3', equivalent: false, notes: 'diff' },
    ],
    status: 'published',
    ...overrides,
  };
}

describe('engineering.publishEquivalence handler', () => {
  it('publishes equivalence successfully on the happy path', async () => {
    const handler = createPublishEquivalenceHandler(makeDeps());
    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.publicationId).toBe('pub-1');
    expect(result.data.projectId).toBe('proj-1');
    expect(result.data.baselineId).toBe('base-1');
    expect(result.data.status).toBe('published');
    expect(result.data.itemCount).toBe(2);
    expect(result.data.equivalentCount).toBe(1);
    expect(result.data.nonEquivalentCount).toBe(1);
    expect(result.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
  });

  it('rejects invalid input with proper error codes', async () => {
    const handler = createPublishEquivalenceHandler(makeDeps());

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) {
      throw new Error('expected failure');
    }
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const missingProject = await handler({ baselineId: 'b', items: [] });
    expect(missingProject.ok).toBe(false);
    if (missingProject.ok) {
      throw new Error('expected failure');
    }
    expect(missingProject.error.code).toBe('MISSING_FIELD');
    expect(missingProject.error.details).toEqual({ field: 'projectId' });

    const badItems = await handler({
      projectId: 'p',
      baselineId: 'b',
      items: [{ itemId: 'i1', sourceRevision: 'r1', targetRevision: 'r1', equivalent: 'yes' }],
    });
    expect(badItems.ok).toBe(false);
    if (badItems.ok) {
      throw new Error('expected failure');
    }
    expect(badItems.error.code).toBe('INVALID_ARGUMENT');
    expect(badItems.error.details).toEqual({ index: 0 });

    const badStatus = await handler(validRequest({ status: 'bogus' as never }));
    expect(badStatus.ok).toBe(false);
    if (badStatus.ok) {
      throw new Error('expected failure');
    }
    expect(badStatus.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const deps = makeDeps();
    const handler = createPublishEquivalenceHandler(deps);
    const request = validRequest({ idempotencyKey: 'key-1' });

    const first = await handler(request);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected success');
    }
    expect(first.data.idempotentReplay).toBe(false);

    const second = await handler(request);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected success');
    }
    expect(second.data.publicationId).toBe(first.data.publicationId);
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.itemCount).toBe(first.data.itemCount);
  });
});
