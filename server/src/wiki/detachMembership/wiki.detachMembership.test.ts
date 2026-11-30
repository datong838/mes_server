import { describe, expect, it } from 'vitest';

import {
  DetachMembershipService,
  InMemoryMembershipRepo,
  WikiDetachMembershipError,
  createDetachMembershipHandler,
  validateDetachMembershipRequest,
  type DetachMembershipResponse,
  type WikiMembershipRecord,
} from './wiki.detachMembership.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function seedRecords(): WikiMembershipRecord[] {
  return [
    {
      wikiId: 'wiki-1',
      memberId: 'member-1',
      role: 'editor',
      attachedAt: '2024-01-01T00:00:00.000Z',
      detachedAt: null,
    },
    {
      wikiId: 'wiki-1',
      memberId: 'owner-1',
      role: 'owner',
      attachedAt: '2024-01-01T00:00:00.000Z',
      detachedAt: null,
    },
    {
      wikiId: 'wiki-1',
      memberId: 'owner-2',
      role: 'owner',
      attachedAt: '2024-01-02T00:00:00.000Z',
      detachedAt: null,
    },
  ];
}

function buildHandler() {
  const repo = new InMemoryMembershipRepo(seedRecords());
  const service = new DetachMembershipService({
    repo,
    now: () => FIXED_NOW,
    newKey: () => 'generated-key',
  });
  return { repo, service, handler: createDetachMembershipHandler({ service }) };
}

describe('validateDetachMembershipRequest', () => {
  it('accepts a valid request', () => {
    const parsed = validateDetachMembershipRequest({
      wikiId: 'wiki-1',
      memberId: 'member-1',
      actorId: 'actor-1',
      reason: 'left team',
      idempotencyKey: 'key-1',
    });
    expect(parsed.wikiId).toBe('wiki-1');
    expect(parsed.memberId).toBe('member-1');
    expect(parsed.actorId).toBe('actor-1');
    expect(parsed.reason).toBe('left team');
    expect(parsed.idempotencyKey).toBe('key-1');
  });

  it('rejects a non-object payload', () => {
    expect(() => validateDetachMembershipRequest(null)).toThrow(WikiDetachMembershipError);
    expect(() => validateDetachMembershipRequest('nope')).toThrow(WikiDetachMembershipError);
  });

  it('rejects missing required fields', () => {
    expect(() => validateDetachMembershipRequest({ memberId: 'm', actorId: 'a' })).toThrow(
      WikiDetachMembershipError,
    );
    expect(() => validateDetachMembershipRequest({ wikiId: 'w', actorId: 'a' })).toThrow(
      WikiDetachMembershipError,
    );
    expect(() => validateDetachMembershipRequest({ wikiId: 'w', memberId: 'm' })).toThrow(
      WikiDetachMembershipError,
    );
  });
});

describe('detachMembershipHandler', () => {
  it('detaches an existing membership (happy path)', async () => {
    const { handler } = buildHandler();
    const result = await handler({
      wikiId: 'wiki-1',
      memberId: 'member-1',
      actorId: 'actor-1',
    });

    expect(result.status).toBe(200);
    const body = result.body as DetachMembershipResponse;
    expect(body.wikiId).toBe('wiki-1');
    expect(body.memberId).toBe('member-1');
    expect(body.detached).toBe(true);
    expect(body.detachedAt).toBe(FIXED_NOW.toISOString());
    expect(body.idempotencyKey).toBe('generated-key');
  });

  it('returns 400 for invalid input', async () => {
    const { handler } = buildHandler();
    const result = await handler({ wikiId: '', memberId: 'member-1', actorId: 'actor-1' });

    expect(result.status).toBe(400);
    const body = result.body as { code: string; message: string };
    expect(body.code).toBe('INVALID_REQUEST');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler } = buildHandler();
    const payload = {
      wikiId: 'wiki-1',
      memberId: 'member-1',
      actorId: 'actor-1',
      idempotencyKey: 'idem-1',
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });

  it('protects the last active owner', async () => {
    const repo = new InMemoryMembershipRepo([
      {
        wikiId: 'wiki-2',
        memberId: 'owner-only',
        role: 'owner',
        attachedAt: '2024-01-01T00:00:00.000Z',
        detachedAt: null,
      },
    ]);
    const service = new DetachMembershipService({ repo, now: () => FIXED_NOW });
    const handler = createDetachMembershipHandler({ service });

    const result = await handler({
      wikiId: 'wiki-2',
      memberId: 'owner-only',
      actorId: 'actor-1',
    });

    expect(result.status).toBe(409);
    const body = result.body as { code: string; message: string };
    expect(body.code).toBe('LAST_OWNER_PROTECTED');
  });

  it('returns 404 when membership does not exist', async () => {
    const { handler } = buildHandler();
    const result = await handler({
      wikiId: 'wiki-1',
      memberId: 'ghost',
      actorId: 'actor-1',
    });

    expect(result.status).toBe(404);
    const body = result.body as { code: string; message: string };
    expect(body.code).toBe('MEMBERSHIP_NOT_FOUND');
  });
});
