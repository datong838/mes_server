import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftRepo,
  InMemoryReceiptRepo,
  PublishDraftService,
  createDefaultPublishDraftHandler,
  createPublishDraftHandler,
  type DraftRecord,
  type PublishDraftRequest,
} from './rule.profileAdoption.publishDraft.handler.js';

function makeDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    tenantId: 'tenant-1',
    profileId: 'profile-1',
    status: 'draft',
    version: 1,
    payload: { name: 'default' },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRequest(overrides: Partial<PublishDraftRequest> = {}): PublishDraftRequest {
  return {
    tenantId: 'tenant-1',
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function buildService(): PublishDraftService {
  const draftRepo = new InMemoryDraftRepo();
  draftRepo.save(makeDraft());
  const receiptRepo = new InMemoryReceiptRepo();
  return new PublishDraftService({
    draftRepo,
    receiptRepo,
    now: () => new Date('2024-02-01T00:00:00.000Z'),
    newReceiptId: (seed: string) => `rcpt_${seed}`,
  });
}

describe('rule.profileAdoption.publishDraft', () => {
  it('publishes a draft and returns a receipt (happy path)', async () => {
    const service = buildService();
    const handler = createPublishDraftHandler({ service });

    const response = await handler(makeRequest({ expectedVersion: 1 }));

    expect(response.ok).toBe(true);
    expect(response.code).toBe('OK');
    expect(response.receipt).toBeDefined();
    expect(response.receipt?.resultKind).toBe('published');
    expect(response.receipt?.draftId).toBe('draft-1');
    expect(response.receipt?.version).toBe(2);
    expect(response.receipt?.publishedAt).toBe('2024-02-01T00:00:00.000Z');
  });

  it('rejects invalid request parameters', async () => {
    const service = buildService();
    const handler = createPublishDraftHandler({ service });

    const missingTenant = await handler(makeRequest({ tenantId: '' }));
    expect(missingTenant.ok).toBe(false);
    expect(missingTenant.code).toBe('INVALID_REQUEST');

    const missingDraft = await handler(makeRequest({ draftId: '   ' }));
    expect(missingDraft.ok).toBe(false);
    expect(missingDraft.code).toBe('INVALID_REQUEST');

    const missingKey = await handler(makeRequest({ idempotencyKey: '' }));
    expect(missingKey.ok).toBe(false);
    expect(missingKey.code).toBe('INVALID_REQUEST');

    const badVersion = await handler(
      makeRequest({ expectedVersion: Number.NaN }),
    );
    expect(badVersion.ok).toBe(false);
    expect(badVersion.code).toBe('INVALID_REQUEST');
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const service = buildService();
    const handler = createPublishDraftHandler({ service });

    const first = await handler(makeRequest());
    expect(first.ok).toBe(true);
    expect(first.receipt?.receiptId).toBeDefined();

    const second = await handler(makeRequest());
    expect(second.ok).toBe(true);
    expect(second.code).toBe('OK');
    expect(second.receipt?.receiptId).toBe(first.receipt?.receiptId);
    expect(second.receipt?.version).toBe(first.receipt?.version);
  });

  it('reports DRAFT_NOT_FOUND and VERSION_CONFLICT appropriately', async () => {
    const service = buildService();
    const handler = createPublishDraftHandler({ service });

    const notFound = await handler(makeRequest({ draftId: 'missing' }));
    expect(notFound.ok).toBe(false);
    expect(notFound.code).toBe('DRAFT_NOT_FOUND');

    const conflict = await handler(makeRequest({ expectedVersion: 99 }));
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('VERSION_CONFLICT');
  });

  it('exposes a default handler that works end to end', async () => {
    const handler = createDefaultPublishDraftHandler();
    const response = await handler(makeRequest({ draftId: 'unknown-draft' }));
    expect(response.ok).toBe(false);
    expect(response.code).toBe('DRAFT_NOT_FOUND');
  });
});
