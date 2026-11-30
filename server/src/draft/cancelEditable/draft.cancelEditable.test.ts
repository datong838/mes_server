import { describe, expect, it } from 'vitest';
import {
  CancelEditableHandler,
  InMemoryDraftRepo,
  type CancelEditableResponse,
  type DraftRecord,
} from './draft.cancelEditable.handler.js';

function seedDraft(repo: InMemoryDraftRepo, overrides: Partial<DraftRecord> = {}): DraftRecord {
  const record: DraftRecord = {
    draftId: 'd-1',
    tenantId: 't-1',
    ownerId: 'u-1',
    status: 'editable',
    version: 3,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
  repo.seed(record);
  return record;
}

describe('draft.cancelEditable handler', () => {
  it('cancels an editable draft (happy path)', async () => {
    const repo = new InMemoryDraftRepo();
    seedDraft(repo);
    const handler = new CancelEditableHandler(repo);

    const res = await handler.handle({
      draftId: 'd-1',
      tenantId: 't-1',
      ownerId: 'u-1',
      expectedVersion: 3,
    });

    expect(res.status).toBe(200);
    const body = res.body as CancelEditableResponse;
    expect(body.status).toBe('cancelled');
    expect(body.version).toBe(4);
    expect(body.idempotentReplay).toBe(false);

    const stored = await repo.findById('t-1', 'd-1');
    expect(stored?.status).toBe('cancelled');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryDraftRepo();
    seedDraft(repo);
    const handler = new CancelEditableHandler(repo);

    const missing = await handler.handle({ tenantId: 't-1', ownerId: 'u-1' });
    expect(missing.status).toBe(400);
    expect((missing.body as { code: string }).code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler.handle({
      draftId: 'd-1',
      tenantId: 't-1',
      ownerId: 'u-1',
      expectedVersion: -1,
    });
    expect(badVersion.status).toBe(400);
    expect((badVersion.body as { code: string }).code).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle(null);
    expect(notObject.status).toBe(400);
  });

  it('is idempotent on repeated submission with same idempotencyKey', async () => {
    const repo = new InMemoryDraftRepo();
    seedDraft(repo);
    const handler = new CancelEditableHandler(repo);

    const payload = {
      draftId: 'd-1',
      tenantId: 't-1',
      ownerId: 'u-1',
      idempotencyKey: 'idem-1',
    };

    const first = await handler.handle(payload);
    expect(first.status).toBe(200);
    const firstBody = first.body as CancelEditableResponse;
    expect(firstBody.idempotentReplay).toBe(false);

    const second = await handler.handle(payload);
    expect(second.status).toBe(200);
    const secondBody = second.body as CancelEditableResponse;
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.version).toBe(firstBody.version);
    expect(secondBody.cancelledAt).toBe(firstBody.cancelledAt);
  });

  it('returns DRAFT_NOT_EDITABLE when draft already cancelled without idempotencyKey', async () => {
    const repo = new InMemoryDraftRepo();
    seedDraft(repo, { status: 'cancelled' });
    const handler = new CancelEditableHandler(repo);

    const res = await handler.handle({ draftId: 'd-1', tenantId: 't-1', ownerId: 'u-1' });
    expect(res.status).toBe(409);
    expect((res.body as { code: string }).code).toBe('DRAFT_NOT_EDITABLE');
  });

  it('returns DRAFT_NOT_FOUND and FORBIDDEN appropriately', async () => {
    const repo = new InMemoryDraftRepo();
    seedDraft(repo);
    const handler = new CancelEditableHandler(repo);

    const notFound = await handler.handle({
      draftId: 'missing',
      tenantId: 't-1',
      ownerId: 'u-1',
    });
    expect(notFound.status).toBe(404);
    expect((notFound.body as { code: string }).code).toBe('DRAFT_NOT_FOUND');

    const forbidden = await handler.handle({
      draftId: 'd-1',
      tenantId: 't-1',
      ownerId: 'other-user',
    });
    expect(forbidden.status).toBe(403);
    expect((forbidden.body as { code: string }).code).toBe('FORBIDDEN');
  });
});
