import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftBundleRepo,
  isEngineeringError,
  publishDraftBundleHandler,
  validatePublishDraftBundleRequest,
  type DraftBundleRecord,
  type PublishDraftBundleDeps,
} from './engineering.publishDraftBundle.handler.js';

function makeDeps(seed: readonly DraftBundleRecord[]): PublishDraftBundleDeps {
  return {
    repo: createInMemoryDraftBundleRepo(seed),
    now: () => new Date('2024-05-01T00:00:00.000Z'),
    newId: () => 'fixed-id',
  };
}

const baseSeed: DraftBundleRecord[] = [
  {
    bundleId: 'bundle-1',
    draftVersion: 3,
    publishedVersion: null,
    status: 'draft',
    publishedAt: null,
    publishedBy: null,
  },
];

describe('engineering.publishDraftBundle', () => {
  it('publishes a draft bundle on the happy path', async () => {
    const deps = makeDeps(baseSeed);
    const result = await publishDraftBundleHandler(
      { bundleId: 'bundle-1', draftVersion: 3, publishedBy: 'alice' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.bundleId).toBe('bundle-1');
    expect(result.value.publishedVersion).toBe(3);
    expect(result.value.status).toBe('published');
    expect(result.value.publishedBy).toBe('alice');
    expect(result.value.publishedAt).toBe('2024-05-01T00:00:00.000Z');
    expect(result.value.idempotent).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps(baseSeed);
    const missing = await publishDraftBundleHandler({ draftVersion: 3, publishedBy: 'alice' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await publishDraftBundleHandler(
      { bundleId: 'bundle-1', draftVersion: 0, publishedBy: 'alice' },
      deps,
    );
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) return;
    expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = validatePublishDraftBundleRequest('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission of the same draft version', async () => {
    const deps = makeDeps(baseSeed);
    const first = await publishDraftBundleHandler(
      { bundleId: 'bundle-1', draftVersion: 3, publishedBy: 'alice' },
      deps,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotent).toBe(false);

    const second = await publishDraftBundleHandler(
      { bundleId: 'bundle-1', draftVersion: 3, publishedBy: 'alice' },
      deps,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotent).toBe(true);
    expect(second.value.publishedVersion).toBe(first.value.publishedVersion);
    expect(second.value.publishedAt).toBe(first.value.publishedAt);
  });

  it('reports version conflict and missing bundle with typed errors', async () => {
    const deps = makeDeps(baseSeed);
    const conflict = await publishDraftBundleHandler(
      { bundleId: 'bundle-1', draftVersion: 2, publishedBy: 'alice' },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('VERSION_CONFLICT');
    expect(isEngineeringError(conflict.error)).toBe(true);

    const missing = await publishDraftBundleHandler(
      { bundleId: 'bundle-x', draftVersion: 1, publishedBy: 'alice' },
      deps,
    );
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('BUNDLE_NOT_FOUND');
  });
});
