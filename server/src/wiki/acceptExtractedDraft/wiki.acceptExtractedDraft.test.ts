import { describe, expect, it } from 'vitest';
import {
  InMemoryWikiAcceptRepo,
  handleAcceptExtractedDraft,
} from './wiki.acceptExtractedDraft.handler.js';
import type {
  AcceptExtractedDraftResponse,
  ExtractedDraftRecord,
} from './wiki.acceptExtractedDraft.handler.js';

function makeDraft(overrides: Partial<ExtractedDraftRecord> = {}): ExtractedDraftRecord {
  return {
    draftId: 'draft-1',
    wikiSpaceId: 'space-1',
    title: 'Extracted Title',
    content: 'Extracted body content',
    sourceRef: 'src://doc/1',
    status: 'pending',
    acceptedPageId: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const fixedNow = (): string => '2024-06-01T12:00:00.000Z';
const fixedId = (): string => 'page-fixed-1';

describe('wiki.acceptExtractedDraft handler', () => {
  it('accepts a pending draft and creates a wiki page (normal path)', async () => {
    const repo = new InMemoryWikiAcceptRepo([makeDraft()]);
    const result = await handleAcceptExtractedDraft(
      {
        draftId: 'draft-1',
        wikiSpaceId: 'space-1',
        idempotencyKey: 'idem-1',
      },
      repo,
      fixedNow,
      fixedId,
    );

    expect(result.ok).toBe(true);
    const data = result.data as AcceptExtractedDraftResponse;
    expect(data.pageId).toBe('page-fixed-1');
    expect(data.draftId).toBe('draft-1');
    expect(data.wikiSpaceId).toBe('space-1');
    expect(data.version).toBe(1);
    expect(data.acceptedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(data.idempotentReplay).toBe(false);

    const page = repo.peekPage('page-fixed-1');
    expect(page).not.toBeNull();
    expect(page?.title).toBe('Extracted Title');
    expect(page?.content).toBe('Extracted body content');
    expect(page?.sourceDraftId).toBe('draft-1');

    const draft = await repo.getDraft('draft-1');
    expect(draft?.status).toBe('accepted');
    expect(draft?.acceptedPageId).toBe('page-fixed-1');
  });

  it('applies title/content overrides when provided', async () => {
    const repo = new InMemoryWikiAcceptRepo([makeDraft()]);
    const result = await handleAcceptExtractedDraft(
      {
        draftId: 'draft-1',
        wikiSpaceId: 'space-1',
        idempotencyKey: 'idem-override',
        title: 'Overridden Title',
        content: 'Overridden content',
      },
      repo,
      fixedNow,
      fixedId,
    );

    expect(result.ok).toBe(true);
    const page = repo.peekPage('page-fixed-1');
    expect(page?.title).toBe('Overridden Title');
    expect(page?.content).toBe('Overridden content');
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const repo = new InMemoryWikiAcceptRepo([makeDraft()]);

    const notObject = await handleAcceptExtractedDraft(null, repo, fixedNow, fixedId);
    expect(notObject.ok).toBe(false);
    expect(notObject.error?.code).toBe('INVALID_INPUT');

    const missingDraftId = await handleAcceptExtractedDraft(
      { wikiSpaceId: 'space-1', idempotencyKey: 'idem-x' },
      repo,
      fixedNow,
      fixedId,
    );
    expect(missingDraftId.ok).toBe(false);
    expect(missingDraftId.error?.code).toBe('INVALID_INPUT');
    expect(missingDraftId.error?.details?.field).toBe('draftId');

    const badTitle = await handleAcceptExtractedDraft(
      {
        draftId: 'draft-1',
        wikiSpaceId: 'space-1',
        idempotencyKey: 'idem-y',
        title: 123,
      },
      repo,
      fixedNow,
      fixedId,
    );
    expect(badTitle.ok).toBe(false);
    expect(badTitle.error?.code).toBe('INVALID_INPUT');
    expect(badTitle.error?.details?.field).toBe('title');
  });

  it('returns the same result on duplicate submission (idempotent replay)', async () => {
    const repo = new InMemoryWikiAcceptRepo([makeDraft()]);
    const payload = {
      draftId: 'draft-1',
      wikiSpaceId: 'space-1',
      idempotencyKey: 'idem-dup',
    };

    const first = await handleAcceptExtractedDraft(payload, repo, fixedNow, fixedId);
    expect(first.ok).toBe(true);
    const firstData = first.data as AcceptExtractedDraftResponse;
    expect(firstData.idempotentReplay).toBe(false);

    const second = await handleAcceptExtractedDraft(payload, repo, fixedNow, () => 'page-other');
    expect(second.ok).toBe(true);
    const secondData = second.data as AcceptExtractedDraftResponse;
    expect(secondData.idempotentReplay).toBe(true);
    expect(secondData.pageId).toBe(firstData.pageId);
    expect(secondData.acceptedAt).toBe(firstData.acceptedAt);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const repo = new InMemoryWikiAcceptRepo([]);
    const result = await handleAcceptExtractedDraft(
      { draftId: 'missing', wikiSpaceId: 'space-1', idempotencyKey: 'idem-m' },
      repo,
      fixedNow,
      fixedId,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DRAFT_NOT_FOUND');
  });

  it('returns SPACE_MISMATCH when draft belongs to another space', async () => {
    const repo = new InMemoryWikiAcceptRepo([makeDraft({ wikiSpaceId: 'space-2' })]);
    const result = await handleAcceptExtractedDraft(
      { draftId: 'draft-1', wikiSpaceId: 'space-1', idempotencyKey: 'idem-s' },
      repo,
      fixedNow,
      fixedId,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SPACE_MISMATCH');
  });

  it('returns DRAFT_ALREADY_ACCEPTED for an accepted draft', async () => {
    const repo = new InMemoryWikiAcceptRepo([
      makeDraft({ status: 'accepted', acceptedPageId: 'page-old' }),
    ]);
    const result = await handleAcceptExtractedDraft(
      { draftId: 'draft-1', wikiSpaceId: 'space-1', idempotencyKey: 'idem-a' },
      repo,
      fixedNow,
      fixedId,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('DRAFT_ALREADY_ACCEPTED');
  });
});
