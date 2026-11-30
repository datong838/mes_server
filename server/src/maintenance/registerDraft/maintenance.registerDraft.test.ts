import { describe, expect, it } from 'vitest';

import {
  InMemoryMaintenanceDraftRepo,
  createRegisterDraftHandler,
  registerDraft,
  type MaintenanceDraftDeps,
} from './maintenance.registerDraft.handler.js';

const FIXED_NOW = new Date('2025-01-01T00:00:00.000Z');

function makeDeps(): MaintenanceDraftDeps {
  let counter = 0;
  return {
    repo: new InMemoryMaintenanceDraftRepo(),
    now: () => FIXED_NOW,
    newId: () => `draft-${++counter}`,
  };
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deviceId: 'device-001',
    title: 'Quarterly pump inspection',
    description: 'Inspect pump seals and replace worn gaskets.',
    scheduledAt: '2025-02-01T08:30:00.000Z',
    requestedBy: 'user-42',
    idempotencyKey: 'idem-abc-123',
    ...overrides,
  };
}

describe('maintenance.registerDraft', () => {
  it('creates a draft on the happy path', async () => {
    const deps = makeDeps();
    const result = await registerDraft(validBody(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.replayed).toBe(false);
    expect(result.draft.id).toBe('draft-1');
    expect(result.draft.status).toBe('DRAFT');
    expect(result.draft.deviceId).toBe('device-001');
    expect(result.draft.createdAt).toBe(FIXED_NOW.toISOString());
  });

  it('rejects invalid arguments with error codes', async () => {
    const deps = makeDeps();

    const notObject = await registerDraft('not-an-object', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }

    const missing = await registerDraft(validBody({ title: '' }), deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('MISSING_FIELD');
      expect(missing.details?.['title']).toBeDefined();
    }

    const badTimestamp = await registerDraft(
      validBody({ scheduledAt: 'not-a-date' }),
      deps,
    );
    expect(badTimestamp.ok).toBe(false);
    if (!badTimestamp.ok) {
      expect(badTimestamp.code).toBe('INVALID_TIMESTAMP');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const handler = createRegisterDraftHandler(deps);

    const first = await handler(validBody());
    const second = await handler(validBody({ title: 'Different title' }));

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.draft.id).toBe(first.draft.id);
    expect(second.draft.title).toBe(first.draft.title);
  });
});
