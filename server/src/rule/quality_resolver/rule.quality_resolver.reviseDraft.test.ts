import { describe, expect, it } from 'vitest';

import {
  createInMemoryReviseDraftRepo,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftRequest,
  type ReviseDraftResponse,
} from './rule.quality_resolver.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 3,
    name: 'baseline',
    description: 'initial draft',
    rules: [{ ruleId: 'r1', expression: 'a > 1', enabled: true }],
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeHandler() {
  let counter = 0;
  const repo = createInMemoryReviseDraftRepo([seedDraft()]);
  const handler = createReviseDraftHandler({
    repo,
    newId: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
    now: () => new Date('2024-02-02T03:04:05.000Z'),
  });
  return { handler, repo };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedVersion: 3,
    idempotencyKey: 'idem-1',
    payload: { name: 'revised' },
    ...overrides,
  };
}

function expectOk(resp: ReviseDraftResponse) {
  if (!resp.ok) {
    throw new Error(`expected ok response, got ${resp.error.code}: ${resp.error.message}`);
  }
  return resp.receipt;
}

function expectErr(resp: ReviseDraftResponse) {
  if (resp.ok) {
    throw new Error('expected error response, got ok');
  }
  return resp.error;
}

describe('rule.quality_resolver.reviseDraft', () => {
  it('revises a draft and bumps the version', async () => {
    const { handler, repo } = makeHandler();

    const receipt = expectOk(await handler(baseRequest()));
    expect(receipt.resultKind).toBe('revised');
    expect(receipt.draftId).toBe('draft-1');
    expect(receipt.version).toBe(4);
    expect(receipt.receiptId).toBe('receipt-1');
    expect(receipt.revisedAt).toBe('2024-02-02T03:04:05.000Z');

    const stored = await repo.findDraft('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.version).toBe(4);
    expect(stored?.name).toBe('revised');
    expect(stored?.description).toBe('initial draft');
    expect(stored?.rules).toEqual([{ ruleId: 'r1', expression: 'a > 1', enabled: true }]);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();

    const missingDraftId = expectErr(
      await handler(baseRequest({ draftId: '' })),
    );
    expect(missingDraftId.code).toBe('INVALID_ARGUMENT');

    const badVersion = expectErr(
      await handler(baseRequest({ expectedVersion: -1 })),
    );
    expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const emptyPayload = expectErr(
      await handler(baseRequest({ payload: {} })),
    );
    expect(emptyPayload.code).toBe('INVALID_ARGUMENT');

    const badRule = expectErr(
      await handler(
        baseRequest({
          payload: { rules: [{ ruleId: 'r2', expression: '' }] },
        }),
      ),
    );
    expect(badRule.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the original receipt for a repeated idempotencyKey', async () => {
    const { handler, repo } = makeHandler();

    const first = expectOk(await handler(baseRequest()));
    const second = expectOk(await handler(baseRequest()));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);
    expect(second.resultKind).toBe('replayed');

    const stored = await repo.findDraft('draft-1');
    expect(stored?.version).toBe(4);
  });

  it('reports VERSION_CONFLICT when expectedVersion is stale', async () => {
    const { handler } = makeHandler();

    const err = expectErr(await handler(baseRequest({ expectedVersion: 2 })));
    expect(err.code).toBe('VERSION_CONFLICT');
    expect(err.details).toEqual({ expectedVersion: 2, actualVersion: 3 });
  });

  it('reports DRAFT_NOT_FOUND for unknown drafts', async () => {
    const { handler } = makeHandler();

    const err = expectErr(await handler(baseRequest({ draftId: 'missing' })));
    expect(err.code).toBe('DRAFT_NOT_FOUND');
  });
});
