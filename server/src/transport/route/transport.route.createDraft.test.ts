import { describe, expect, it } from 'vitest';
import {
  createTransportRouteCreateDraftHandler,
  SCHEMA_VERSION,
  type CreateDraftRequest,
} from './transport.route.createDraft.handler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_TIME_SUFFIX_RE = /(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

function makeRequest(overrides: Partial<CreateDraftRequest> = {}): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-route-001',
    businessDate: '2025-01-15',
    reason: 'Create transport route draft',
    sourceContext: { documentId: 'doc-001', documentType: 'transport.order' },
    body: { routeCode: 'RT-001', stops: [{ sequence: 1, siteCode: 'SITE-A' }] },
    ...overrides,
  };
}

describe('transport.route.createDraft handler', () => {
  it('creates a draft with a schema-conformant response', async () => {
    const handler = createTransportRouteCreateDraftHandler();
    const response = await handler.handle(makeRequest());

    expect(Object.keys(response).sort()).toEqual([
      'completedAt',
      'receiptId',
      'replayed',
      'result',
      'schemaVersion',
      'snapshotId',
    ]);
    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_RE);
    expect(response.snapshotId).toMatch(UUID_RE);
    expect(response.completedAt).toMatch(ISO_DATE_TIME_SUFFIX_RE);
    expect(response.replayed).toBe(false);
    expect(Object.keys(response.result).sort()).toEqual([
      'contentDigest',
      'draftId',
      'draftRevisionId',
      'draftVersion',
      'formalEffect',
      'state',
    ]);
    expect(response.result.draftId).toMatch(UUID_RE);
    expect(response.result.draftRevisionId).toMatch(UUID_RE);
    expect(response.result.draftVersion).toBe('1');
    expect(response.result.contentDigest).toMatch(DIGEST_RE);
    expect(response.result.state).toBe('draft');
    expect(response.result.formalEffect).toBe('none');
  });

  it('rejects invalid parameters with INVALID_REQUEST', async () => {
    const handler = createTransportRouteCreateDraftHandler();

    await expect(
      handler.handle(makeRequest({ businessDate: '2025-02-30' })),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      handler.handle(makeRequest({ reason: '' })),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('returns the original response for a repeated idempotency key', async () => {
    const handler = createTransportRouteCreateDraftHandler();
    const request = makeRequest({ idempotencyKey: 'idem-duplicate-001' });

    const first = await handler.handle(request);
    const second = await handler.handle(request);

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftRevisionId).toBe(first.result.draftRevisionId);
    expect(second.result.contentDigest).toBe(first.result.contentDigest);
    expect(second.replayed).toBe(false);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const handler = createTransportRouteCreateDraftHandler();

    await handler.handle(makeRequest({ idempotencyKey: 'idem-conflict-001', reason: 'first' }));

    await expect(
      handler.handle(makeRequest({ idempotencyKey: 'idem-conflict-001', reason: 'second' })),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});
