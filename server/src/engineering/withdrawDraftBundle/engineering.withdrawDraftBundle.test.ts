import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftBundleRepo,
  withdrawDraftBundle,
  type DraftBundleRecord,
  type HandlerDeps,
} from './engineering.withdrawDraftBundle.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function makeDeps(seed: DraftBundleRecord[]): HandlerDeps {
  return {
    repo: createInMemoryDraftBundleRepo(seed),
    clock: { now: () => FIXED_NOW },
  };
}

function draftRecord(overrides: Partial<DraftBundleRecord> = {}): DraftBundleRecord {
  return {
    bundleId: 'bundle-0001',
    projectId: 'proj-01',
    status: 'draft',
    version: 3,
    withdrawnAt: null,
    updatedAt: '2024-04-30T00:00:00.000Z',
    ...overrides,
  };
}

const validRequest = {
  bundleId: 'bundle-0001',
  projectId: 'proj-01',
  operatorId: 'user-42',
  reason: 'superseded by new draft',
  expectedVersion: 3,
  idempotencyKey: 'idem-key-0001',
};

describe('engineering.withdrawDraftBundle', () => {
  it('withdraws a draft bundle on the happy path', async () => {
    const deps = makeDeps([draftRecord()]);
    const result = await withdrawDraftBundle(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('withdrawn');
    expect(result.data.version).toBe(4);
    expect(result.data.withdrawnAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await deps.repo.findById('bundle-0001');
    expect(stored?.status).toBe('withdrawn');
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([draftRecord()]);

    const missingBundle = await withdrawDraftBundle(
      { projectId: 'proj-01', operatorId: 'user-42' },
      deps,
    );
    expect(missingBundle.ok).toBe(false);
    if (!missingBundle.ok) {
      expect(missingBundle.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await withdrawDraftBundle(
      { ...validRequest, expectedVersion: 0 },
      deps,
    );
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await withdrawDraftBundle('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const deps = makeDeps([draftRecord()]);

    const first = await withdrawDraftBundle(validRequest, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotentReplay).toBe(false);

    const second = await withdrawDraftBundle(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.withdrawnAt).toBe(first.data.withdrawnAt);

    const stored = await deps.repo.findById('bundle-0001');
    expect(stored?.version).toBe(4);
  });

  it('returns NOT_FOUND for unknown bundle and VERSION_CONFLICT for stale version', async () => {
    const deps = makeDeps([draftRecord()]);

    const notFound = await withdrawDraftBundle(
      { ...validRequest, bundleId: 'bundle-9999', idempotencyKey: 'idem-key-9999' },
      deps,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const stale = await withdrawDraftBundle(
      { ...validRequest, expectedVersion: 2, idempotencyKey: 'idem-key-0002' },
      deps,
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('VERSION_CONFLICT');
    }
  });
});
