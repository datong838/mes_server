import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftBundleRepo,
  submitDraftBundle,
  type DraftBundleRecord,
  type HandlerDeps,
} from './engineering.submitDraftBundle.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function makeDeps(records: readonly DraftBundleRecord[]): HandlerDeps {
  return {
    repo: new InMemoryDraftBundleRepo({ records }),
    clock: { now: () => FIXED_NOW },
  };
}

const draftRecord: DraftBundleRecord = {
  id: 'draft-001',
  tenantId: 'tenant-a',
  version: 3,
  status: 'DRAFT',
  submittedAt: null,
  submittedBy: null,
};

const validInput = {
  tenantId: 'tenant-a',
  actorId: 'user-42',
  draftBundleId: 'draft-001',
  expectedVersion: 3,
  idempotencyKey: 'idem-key-0001',
  comment: 'ready for review',
};

describe('engineering.submitDraftBundle', () => {
  it('submits a draft bundle on the happy path', async () => {
    const deps = makeDeps([draftRecord]);
    const res = await submitDraftBundle(deps, validInput);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.draftBundleId).toBe('draft-001');
    expect(res.data.status).toBe('SUBMITTED');
    expect(res.data.version).toBe(4);
    expect(res.data.submittedBy).toBe('user-42');
    expect(res.data.submittedAt).toBe(FIXED_NOW.toISOString());
    expect(res.data.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([draftRecord]);

    const missingTenant = await submitDraftBundle(deps, { ...validInput, tenantId: '' });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) expect(missingTenant.code).toBe('INVALID_ARGUMENT');

    const badVersion = await submitDraftBundle(deps, { ...validInput, expectedVersion: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const badKey = await submitDraftBundle(deps, { ...validInput, idempotencyKey: 'short' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.code).toBe('INVALID_ARGUMENT');

    const notObject = await submitDraftBundle(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const deps = makeDeps([draftRecord]);

    const first = await submitDraftBundle(deps, validInput);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await submitDraftBundle(deps, validInput);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.submittedAt).toBe(first.data.submittedAt);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const deps = makeDeps([]);
    const res = await submitDraftBundle(deps, validInput);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('DRAFT_NOT_FOUND');
  });

  it('returns VERSION_CONFLICT when expectedVersion mismatches', async () => {
    const deps = makeDeps([draftRecord]);
    const res = await submitDraftBundle(deps, { ...validInput, expectedVersion: 2 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VERSION_CONFLICT');
  });
});
