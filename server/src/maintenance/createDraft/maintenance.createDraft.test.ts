import { describe, it, expect } from 'vitest';
import {
  createDraft,
  InMemoryDraftRepo,
  type CreateDraftDeps,
  type MaintenanceDraft,
} from './maintenance.createDraft.handler.js';

function makeDeps(): CreateDraftDeps {
  let seq = 0;
  return {
    repo: new InMemoryDraftRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `draft-${++seq}`,
  };
}

const baseInput = {
  tenantId: 'tenant-1',
  assetId: 'asset-1',
  title: 'Replace bearing',
  description: 'Bearing worn out',
  priority: 'high',
  scheduledAt: '2024-02-01T08:00:00.000Z',
  createdBy: 'user-1',
  idempotencyKey: 'idem-1',
};

describe('maintenance.createDraft', () => {
  it('creates a draft on the happy path', async () => {
    const deps = makeDeps();
    const result = await createDraft(baseInput, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const draft: MaintenanceDraft = result.data;
    expect(draft.id).toBe('draft-1');
    expect(draft.status).toBe('draft');
    expect(draft.title).toBe('Replace bearing');
    expect(draft.priority).toBe('high');
    expect(draft.scheduledAt).toBe('2024-02-01T08:00:00.000Z');
    expect(draft.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid input with proper error codes', async () => {
    const deps = makeDeps();

    const missing = await createDraft({ ...baseInput, title: '' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
      expect(missing.error.field).toBe('title');
    }

    const badPriority = await createDraft({ ...baseInput, priority: 'critical' }, deps);
    expect(badPriority.ok).toBe(false);
    if (!badPriority.ok) {
      expect(badPriority.error.code).toBe('INVALID_PRIORITY');
    }

    const badDate = await createDraft({ ...baseInput, scheduledAt: 'not-a-date' }, deps);
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_SCHEDULED_AT');
    }

    const notObject = await createDraft(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const first = await createDraft(baseInput, deps);
    const second = await createDraft(baseInput, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.id).toBe(first.data.id);
    expect(second.data.createdAt).toBe(first.data.createdAt);

    const otherTenant = await createDraft({ ...baseInput, tenantId: 'tenant-2' }, deps);
    expect(otherTenant.ok).toBe(true);
    if (!otherTenant.ok) return;
    expect(otherTenant.data.id).not.toBe(first.data.id);
  });
});
