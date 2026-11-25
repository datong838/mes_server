import { describe, expect, it } from 'vitest';

import {
  API_ID,
  CreateDraftError,
  InMemoryCreateDraftStore,
  SCHEMA_VERSION,
  STAGE,
  createDraftPublicationDraft,
  handleCreateDraft,
} from './document.publication.createDraft.handler.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const VERSION_RE = /^[1-9][0-9]{0,18}$/;

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u21-content-lifecycle.design.1',
    currentSource: { id: '11111111-1111-4111-8111-111111111111' },
    iamVector: { id: '22222222-2222-4222-8222-222222222222' },
    target: { channel: 'production' },
    body: { id: '33333333-3333-4333-8333-333333333333' },
    ...overrides,
  };
}

async function captureError(fn: () => Promise<unknown>): Promise<CreateDraftError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof CreateDraftError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to reject with a CreateDraftError');
}

describe('document.publication.createDraft', () => {
  it('creates a publication draft receipt matching the frozen response contract', async () => {
    expect(API_ID).toBe('document.publication.createDraft');
    const store = new InMemoryCreateDraftStore();
    const fixed = new Date('2024-05-01T10:00:00.000Z');

    const response = await createDraftPublicationDraft(baseRequest(), {
      store,
      clock: { now: () => fixed },
    });

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_RE);
    expect(response.completedAt).toBe(fixed.toISOString());
    expect(response.completedAt).toMatch(DATETIME_RE);

    expect(response.result.stage).toBe(STAGE);
    expect(response.result.businessDomainCommandsExecuted).toBe(false);
    expect(response.result.networkDeliveryClaimed).toBe(false);
    expect(response.result.executionAuthorizationGranted).toBe(false);
    expect(response.result.permittedExplanation.length).toBeGreaterThan(0);
    expect(response.result.permittedExplanation.length).toBeLessThanOrEqual(4000);

    expect(response.result.created.map((entry) => entry.kind)).toEqual([
      'draft',
      'draft_revision',
      'release_control',
    ]);
    for (const entry of response.result.created) {
      expect(entry.id).toMatch(UUID_RE);
      expect(entry.auditCreatedAt).toBe(fixed.toISOString());
    }

    expect(response.result.changed.map((entry) => entry.kind)).toEqual([
      'draft',
      'release_control',
    ]);
    for (const entry of response.result.changed) {
      expect(entry.id).toMatch(UUID_RE);
      expect(entry.committedVersion).toMatch(VERSION_RE);
    }

    expect(store.size).toBe(1);
  });

  it('rejects invalid parameters with explicit error codes', async () => {
    const store = new InMemoryCreateDraftStore();

    const notAnObject = await captureError(() =>
      createDraftPublicationDraft(null, { store }),
    );
    expect(notAnObject.code).toBe('INVALID_ARGUMENT');

    const missingBody = await captureError(() =>
      createDraftPublicationDraft(
        {
          schemaVersion: 'u21-content-lifecycle.design.1',
          currentSource: { id: '11111111-1111-4111-8111-111111111111' },
          iamVector: { id: '22222222-2222-4222-8222-222222222222' },
          target: { channel: 'production' },
        },
        { store },
      ),
    );
    expect(missingBody.code).toBe('MISSING_FIELD');
    expect(missingBody.field).toBe('body');

    const badVersion = await captureError(() =>
      createDraftPublicationDraft(baseRequest({ schemaVersion: 'v0' }), { store }),
    );
    expect(badVersion.code).toBe('INVALID_SCHEMA_VERSION');

    const badRef = await captureError(() =>
      createDraftPublicationDraft(baseRequest({ body: 'not-an-object' }), { store }),
    );
    expect(badRef.code).toBe('INVALID_REF');
    expect(badRef.field).toBe('body');

    const badTarget = await captureError(() =>
      createDraftPublicationDraft(
        baseRequest({ target: { channel: '' } }),
        { store },
      ),
    );
    expect(badTarget.code).toBe('INVALID_TARGET');
    expect(badTarget.field).toBe('target.channel');

    const unknownKey = await captureError(() =>
      createDraftPublicationDraft(baseRequest({ extra: true }), { store }),
    );
    expect(unknownKey.code).toBe('INVALID_ARGUMENT');

    expect(store.size).toBe(0);
  });

  it('is idempotent for duplicated submissions of the same request', async () => {
    const store = new InMemoryCreateDraftStore();
    const request = baseRequest();

    const first = await createDraftPublicationDraft(request, { store });
    const second = await createDraftPublicationDraft(request, { store });

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.completedAt).toBe(first.completedAt);
    expect(store.size).toBe(1);

    const other = await createDraftPublicationDraft(
      baseRequest({ target: { channel: 'staging' } }),
      { store },
    );
    expect(other.receiptId).not.toBe(first.receiptId);
    expect(store.size).toBe(2);
  });

  it('wraps results and failures into a handler envelope with status codes', async () => {
    const store = new InMemoryCreateDraftStore();

    const ok = await handleCreateDraft(baseRequest(), { store });
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe(200);
    if (ok.ok) {
      expect(ok.body.result.stage).toBe(STAGE);
      expect(ok.body.result.created).toHaveLength(3);
    }

    const failed = await handleCreateDraft({ schemaVersion: 'u21-content-lifecycle.design.1' }, {
      store,
    });
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe(400);
    if (!failed.ok) {
      expect(failed.error.code).toBe('MISSING_FIELD');
      expect(failed.error.field).toBe('currentSource');
    }
  });
});
