import { describe, expect, it } from 'vitest';
import {
  InMemoryRouteParameterProfileRepo,
  createPublishDraftHandler,
  validatePublishDraftRequest,
  type DraftRecord,
} from './engineering.routeParameterProfile.publishDraft.handler.js';

function makeDeps(seed: DraftRecord[] = []) {
  const repo = new InMemoryRouteParameterProfileRepo(seed);
  let counter = 0;
  const handler = createPublishDraftHandler({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newReceiptId: () => `receipt-${++counter}`,
  });
  return { repo, handler };
}

const validDraft: DraftRecord = {
  profileId: 'profile-1',
  draftVersion: 3,
  status: 'draft',
  publishedVersion: 0,
};

const validRequest = {
  profileId: 'profile-1',
  draftVersion: 3,
  idempotencyKey: 'idem-1',
  operatorId: 'user-1',
  comment: 'publish for release',
};

describe('engineering.routeParameterProfile.publishDraft', () => {
  it('publishes a draft on the happy path', async () => {
    const { handler } = makeDeps([validDraft]);
    const res = await handler(validRequest);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.profileId).toBe('profile-1');
    expect(res.data.publishedVersion).toBe(3);
    expect(res.data.idempotencyKey).toBe('idem-1');
    expect(res.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeDeps([validDraft]);
    const res = await handler({ profileId: '', draftVersion: -1 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details?.fields).toEqual([
      'profileId',
      'draftVersion',
      'idempotencyKey',
      'operatorId',
    ]);
  });

  it('replays the same idempotency key without double publishing', async () => {
    const { handler } = makeDeps([validDraft]);
    const first = await handler(validRequest);
    const second = await handler(validRequest);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.data.resultKind).toBe('published');
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.publishedVersion).toBe(first.data.publishedVersion);
  });

  it('returns NOT_FOUND for unknown profile', async () => {
    const { handler } = makeDeps([]);
    const res = await handler(validRequest);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NOT_FOUND');
  });

  it('returns VERSION_CONFLICT when draft version differs', async () => {
    const { handler } = makeDeps([validDraft]);
    const res = await handler({ ...validRequest, draftVersion: 99 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('VERSION_CONFLICT');
  });

  it('validates request shape directly', () => {
    expect(validatePublishDraftRequest(null).ok).toBe(false);
    const ok = validatePublishDraftRequest(validRequest);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.value.profileId).toBe('profile-1');
  });
});
