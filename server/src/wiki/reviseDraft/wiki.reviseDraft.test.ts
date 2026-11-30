import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  reviseDraft,
  type DraftRecord,
  type ReviseDraftDeps,
} from './wiki.reviseDraft.handler.js';

function makeSeed(): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 3,
    title: 'Old title',
    content: 'Old content',
    summary: 'Old summary',
    editorId: 'user-a',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeDeps(seed: DraftRecord[] = [makeSeed()]): ReviseDraftDeps {
  return {
    repo: createInMemoryDraftRepo(seed),
    now: () => new Date('2024-02-02T00:00:00.000Z'),
  };
}

describe('wiki.reviseDraft', () => {
  it('revises a draft on the happy path and bumps revision', async () => {
    const deps = makeDeps();
    const res = await reviseDraft(deps, {
      draftId: 'draft-1',
      editorId: 'user-b',
      title: 'New title',
      expectedRevision: 3,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.draftId).toBe('draft-1');
      expect(res.data.revision).toBe(4);
      expect(res.data.title).toBe('New title');
      expect(res.data.content).toBe('Old content');
      expect(res.data.editorId).toBe('user-b');
      expect(res.data.updatedAt).toBe('2024-02-02T00:00:00.000Z');
    }
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await reviseDraft(deps, {
      draftId: '',
      editorId: 'user-b',
      expectedRevision: -1,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects a repeated submission with stale revision as REVISION_CONFLICT', async () => {
    const deps = makeDeps();
    const payload = {
      draftId: 'draft-1',
      editorId: 'user-b',
      content: 'First edit',
      expectedRevision: 3,
    };
    const first = await reviseDraft(deps, payload);
    expect(first.ok).toBe(true);
    const second = await reviseDraft(deps, payload);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('REVISION_CONFLICT');
    }
  });

  it('returns NOT_FOUND for an unknown draft', async () => {
    const deps = makeDeps();
    const res = await reviseDraft(deps, {
      draftId: 'missing',
      editorId: 'user-b',
      summary: 'x',
      expectedRevision: 0,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('NOT_FOUND');
    }
  });
});
