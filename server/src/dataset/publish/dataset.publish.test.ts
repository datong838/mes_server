import { describe, expect, it } from 'vitest';
import {
  createInMemoryDatasetPublishRepo,
  isDatasetPublishError,
  publishDataset,
  type DatasetPublishDeps,
  type DatasetPublishError,
} from './dataset.publish.handler.js';

function makeDeps(datasetIds: string[] = ['ds-1']): {
  repo: ReturnType<typeof createInMemoryDatasetPublishRepo>;
  deps: DatasetPublishDeps;
} {
  const repo = createInMemoryDatasetPublishRepo(datasetIds);
  let seq = 0;
  const deps: DatasetPublishDeps = {
    repo,
    newId: () => `pub-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
  return { repo, deps };
}

describe('dataset.publish handler', () => {
  it('publishes a new dataset version (happy path)', async () => {
    const { repo, deps } = makeDeps();

    const res = await publishDataset(
      {
        datasetId: 'ds-1',
        version: '1.2.3',
        publishedBy: 'alice',
        changelog: 'first release',
      },
      deps,
    );

    if (!res.ok) {
      throw new Error(`unexpected failure: ${res.error.code} ${res.error.message}`);
    }

    expect(res.data.status).toBe('published');
    expect(res.data.datasetId).toBe('ds-1');
    expect(res.data.version).toBe('1.2.3');
    expect(res.data.publishId).toBe('pub-1');
    expect(res.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(repo.list()).toHaveLength(1);
  });

  it('is idempotent for a duplicated submission', async () => {
    const { repo, deps } = makeDeps();
    const payload = { datasetId: 'ds-1', version: '1.0.0', publishedBy: 'alice' };

    const first = await publishDataset(payload, deps);
    const second = await publishDataset(payload, deps);

    if (!first.ok || !second.ok) {
      throw new Error('expected both publishes to succeed');
    }

    expect(second.data.publishId).toBe(first.data.publishId);
    expect(second.data.publishedAt).toBe(first.data.publishedAt);
    expect(second.data.version).toBe('1.0.0');
    expect(repo.list()).toHaveLength(1);
  });

  it('rejects invalid parameters with INVALID_INPUT', async () => {
    const { deps } = makeDeps();

    const emptyDatasetId = await publishDataset(
      { datasetId: '   ', version: '1.0.0', publishedBy: 'alice' },
      deps,
    );
    expect(emptyDatasetId.ok).toBe(false);
    if (emptyDatasetId.ok) {
      throw new Error('expected failure for blank datasetId');
    }
    expect(emptyDatasetId.error.code).toBe('INVALID_INPUT');

    const badVersion = await publishDataset(
      { datasetId: 'ds-1', version: '1.0', publishedBy: 'alice' },
      deps,
    );
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) {
      throw new Error('expected failure for non semver version');
    }
    expect(badVersion.error.code).toBe('INVALID_INPUT');

    const missingPublisher = await publishDataset(
      { datasetId: 'ds-1', version: '1.0.0', publishedBy: '' },
      deps,
    );
    expect(missingPublisher.ok).toBe(false);
    if (missingPublisher.ok) {
      throw new Error('expected failure for empty publishedBy');
    }
    expect(missingPublisher.error.code).toBe('INVALID_INPUT');

    const notAnObject = await publishDataset(null, deps);
    expect(notAnObject.ok).toBe(false);
    if (notAnObject.ok) {
      throw new Error('expected failure for null body');
    }
    expect(notAnObject.error.code).toBe('INVALID_INPUT');
  });

  it('returns NOT_FOUND when the dataset does not exist', async () => {
    const { deps } = makeDeps([]);

    const res = await publishDataset(
      { datasetId: 'ds-x', version: '1.0.0', publishedBy: 'alice' },
      deps,
    );

    expect(res.ok).toBe(false);
    if (res.ok) {
      throw new Error('expected failure for unknown dataset');
    }
    expect(res.error.code).toBe('NOT_FOUND');
    expect(res.error.message).toContain('ds-x');
  });

  it('narrows error values with the generic type guard', () => {
    const err: DatasetPublishError = { code: 'NOT_FOUND', message: 'missing' };

    expect(isDatasetPublishError<DatasetPublishError>(err)).toBe(true);
    expect(isDatasetPublishError({ ok: true })).toBe(false);
    expect(isDatasetPublishError(null)).toBe(false);
  });
});
