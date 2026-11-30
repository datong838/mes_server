import { describe, it, expect } from 'vitest';
import {
  reviseDraftHandler,
  createInMemoryDraftRepo,
  isMaintenanceError,
  type MaintenanceDraftRecord,
  type ReviseDraftHandlerDeps,
} from './maintenance.reviseDraft.handler.js';

function seedDraft(overrides: Partial<MaintenanceDraftRecord> = {}): MaintenanceDraftRecord {
  return {
    id: 'draft-1',
    tenantId: 'tenant-1',
    title: 'Original title',
    description: 'Original description',
    status: 'draft',
    revision: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: MaintenanceDraftRecord[]): ReviseDraftHandlerDeps {
  return {
    repo: createInMemoryDraftRepo(seed),
    now: () => new Date('2024-02-02T00:00:00.000Z'),
  };
}

describe('maintenance.reviseDraft', () => {
  it('revises a draft successfully (happy path)', async () => {
    const deps = makeDeps([seedDraft()]);
    const result = await reviseDraftHandler(
      {
        tenantId: 'tenant-1',
        draftId: 'draft-1',
        expectedRevision: 1,
        title: 'Updated title',
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.value.draft.title).toBe('Updated title');
    expect(result.value.draft.description).toBe('Original description');
    expect(result.value.draft.revision).toBe(2);
    expect(result.value.draft.updatedAt).toBe('2024-02-02T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([seedDraft()]);

    const missingTenant = await reviseDraftHandler(
      { draftId: 'draft-1', expectedRevision: 1, title: 'x' },
      deps,
    );
    expect(missingTenant.ok).toBe(false);
    if (missingTenant.ok) {
      throw new Error('expected failure');
    }
    expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await reviseDraftHandler(
      { tenantId: 'tenant-1', draftId: 'draft-1', expectedRevision: -1, title: 'x' },
      deps,
    );
    expect(badRevision.ok).toBe(false);
    if (badRevision.ok) {
      throw new Error('expected failure');
    }
    expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const noFields = await reviseDraftHandler(
      { tenantId: 'tenant-1', draftId: 'draft-1', expectedRevision: 1 },
      deps,
    );
    expect(noFields.ok).toBe(false);
    if (noFields.ok) {
      throw new Error('expected failure');
    }
    expect(noFields.error.code).toBe('INVALID_ARGUMENT');
  });

  it('rejects duplicate submission via revision conflict (idempotency guard)', async () => {
    const deps = makeDeps([seedDraft()]);

    const first = await reviseDraftHandler(
      { tenantId: 'tenant-1', draftId: 'draft-1', expectedRevision: 1, description: 'first edit' },
      deps,
    );
    expect(first.ok).toBe(true);

    const duplicate = await reviseDraftHandler(
      { tenantId: 'tenant-1', draftId: 'draft-1', expectedRevision: 1, description: 'first edit' },
      deps,
    );
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) {
      throw new Error('expected conflict');
    }
    expect(duplicate.error.code).toBe('CONFLICT');
    expect(isMaintenanceError(duplicate.error)).toBe(true);
  });

  it('returns NOT_FOUND for unknown draft', async () => {
    const deps = makeDeps([]);
    const result = await reviseDraftHandler(
      { tenantId: 'tenant-1', draftId: 'missing', expectedRevision: 0, title: 'x' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
