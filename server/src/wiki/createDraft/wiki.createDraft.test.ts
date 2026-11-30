import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftRepo,
  WikiCreateDraftHandler,
  WikiCreateDraftService,
  WikiError,
  createWikiCreateDraftHandler,
  validateCreateDraftInput,
  type DraftRepo,
  type WikiDraft,
} from './wiki.createDraft.handler.js';

function makeHandler(): WikiCreateDraftHandler {
  let counter = 0;
  const repo = new InMemoryDraftRepo();
  const service = new WikiCreateDraftService(repo, {
    newId: () => `draft-${++counter}`,
    now: () => '2024-01-01T00:00:00.000Z',
  });
  return new WikiCreateDraftHandler(service);
}

describe('wiki.createDraft handler', () => {
  it('creates a draft on the happy path', async () => {
    const handler = makeHandler();
    const res = await handler.handle({
      spaceId: 'space-1',
      title: 'Hello',
      content: 'world',
      authorId: 'user-1',
      requestId: 'req-1',
    });

    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.created).toBe(true);
    const draft = res.body.draft as unknown as WikiDraft;
    expect(draft.id).toBe('draft-1');
    expect(draft.spaceId).toBe('space-1');
    expect(draft.title).toBe('Hello');
    expect(draft.content).toBe('world');
    expect(draft.status).toBe('draft');
    expect(draft.authorId).toBe('user-1');
    expect(draft.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const handler = makeHandler();
    const res = await handler.handle({ spaceId: '', title: 'x', authorId: 'u' });

    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('INVALID_INPUT');
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const handler = makeHandler();
    const payload = {
      spaceId: 'space-1',
      title: 'Hello',
      authorId: 'user-1',
      requestId: 'req-dup',
    };

    const first = await handler.handle(payload);
    const second = await handler.handle(payload);

    expect(first.status).toBe(201);
    expect(first.body.created).toBe(true);
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);
    const a = first.body.draft as unknown as WikiDraft;
    const b = second.body.draft as unknown as WikiDraft;
    expect(b.id).toBe(a.id);
  });
});

describe('validateCreateDraftInput', () => {
  it('normalizes optional fields', () => {
    const input = validateCreateDraftInput({
      spaceId: 's',
      title: 't',
      authorId: 'a',
      content: 'c',
      requestId: 'r',
    });
    expect(input).toEqual({
      spaceId: 's',
      title: 't',
      authorId: 'a',
      content: 'c',
      requestId: 'r',
    });
  });

  it('throws WikiError for non-object input', () => {
    expect(() => validateCreateDraftInput(null)).toThrow(WikiError);
    expect(() => validateCreateDraftInput('nope')).toThrow(WikiError);
  });

  it('throws WikiError when content has wrong type', () => {
    expect(() =>
      validateCreateDraftInput({ spaceId: 's', title: 't', authorId: 'a', content: 42 }),
    ).toThrow(WikiError);
  });
});

describe('WikiCreateDraftService', () => {
  it('persists drafts through the repo', async () => {
    const saved: WikiDraft[] = [];
    const repo: DraftRepo = {
      async findByIdempotencyKey(): Promise<WikiDraft | undefined> {
        return undefined;
      },
      async save(draft: WikiDraft): Promise<void> {
        saved.push(draft);
      },
    };
    const service = new WikiCreateDraftService(repo, {
      newId: () => 'fixed-id',
      now: () => '2024-02-02T00:00:00.000Z',
    });

    const result = await service.createDraft({
      spaceId: 's',
      title: 't',
      authorId: 'a',
    });

    expect(result.created).toBe(true);
    expect(result.draft.id).toBe('fixed-id');
    expect(result.draft.content).toBe('');
    expect(saved).toHaveLength(1);
  });

  it('returns existing draft for duplicate idempotency key', async () => {
    const repo = new InMemoryDraftRepo();
    const service = new WikiCreateDraftService(repo, {
      newId: () => 'id-1',
      now: () => '2024-03-03T00:00:00.000Z',
    });
    const input = { spaceId: 's', title: 't', authorId: 'a', requestId: 'k' };

    const first = await service.createDraft(input);
    const second = await service.createDraft(input);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.draft.id).toBe(first.draft.id);
  });

  it('factory wires a default in-memory repo', async () => {
    const handler = createWikiCreateDraftHandler();
    const res = await handler.handle({ spaceId: 's', title: 't', authorId: 'a' });
    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
  });
});
