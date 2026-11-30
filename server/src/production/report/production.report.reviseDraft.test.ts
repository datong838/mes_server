import { describe, expect, it } from 'vitest';

import {
  InMemoryReportRepo,
  ReviseDraftService,
  createReviseDraftHandler,
  handler as defaultHandler,
  validateRequest,
} from './production.report.reviseDraft.handler.js';
import type { DraftRecord, HandlerResult, ReviseDraftResponse } from './production.report.reviseDraft.handler.js';

const BASE_TIME = Date.parse('2024-01-01T00:00:00.000Z');

function expectSuccess(result: HandlerResult): ReviseDraftResponse {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.code}: ${result.message}`);
  }
  return result.data;
}

function makeDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  const base: DraftRecord = {
    id: 'draft-1',
    version: 1,
    payload: { rows: [1] },
    updatedAt: '2023-12-31T00:00:00.000Z',
  };
  return { ...base, ...overrides };
}

function makeHarness() {
  const repo = new InMemoryReportRepo();
  let tick = 0;
  const now = (): Date => new Date(BASE_TIME + tick++ * 1000);
  let seq = 0;
  const newId = (): string => {
    seq += 1;
    return `receipt-${seq}`;
  };
  const call = createReviseDraftHandler(repo, now);
  const service = new ReviseDraftService({ repo, now, newId });
  return { repo, call, service };
}

describe('production.report.reviseDraft handler', () => {
  it('revises an existing draft and persists the new version (happy path)', () => {
    const { repo, call } = makeHarness();
    repo.saveDraft(makeDraft());

    const input = {
      draftId: 'draft-1',
      idempotencyKey: 'key-1',
      payload: { rows: [1, 2] },
      note: 'add second row',
      expectedVersion: 1,
    };

    const data = expectSuccess(call(input));

    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.idempotencyKey).toBe('key-1');
    expect(data.version).toBe(2);
    expect(data.receiptId.length).toBeGreaterThan(0);
    expect(data.revisedAt).toBe(new Date(BASE_TIME).toISOString());

    const stored = repo.getDraft('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.version).toBe(2);
    expect(stored?.payload).toEqual({ rows: [1, 2] });
    expect(stored?.note).toBe('add second row');
    expect(stored?.updatedAt).toBe(data.revisedAt);

    input.payload.rows.push(3);
    expect(repo.getDraft('draft-1')?.payload).toEqual({ rows: [1, 2] });
  });

  it('rejects invalid requests with INVALID_REQUEST', () => {
    const { call } = makeHarness();
    const invalids: unknown[] = [
      null,
      undefined,
      'not-an-object',
      42,
      {},
      { idempotencyKey: 'key', payload: {} },
      { draftId: '', idempotencyKey: 'key', payload: {} },
      { draftId: 'draft-1', idempotencyKey: '   ', payload: {} },
      { draftId: 'draft-1', idempotencyKey: 'key' },
      { draftId: 'draft-1', idempotencyKey: 'key', payload: [1, 2] },
      { draftId: 'draft-1', idempotencyKey: 'key', payload: {}, note: 7 },
      { draftId: 'draft-1', idempotencyKey: 'key', payload: {}, expectedVersion: '1' },
      { draftId: 'draft-1', idempotencyKey: 'key', payload: {}, expectedVersion: 0 },
      { draftId: 'draft-1', idempotencyKey: 'key', payload: {}, expectedVersion: 1.5 },
    ];

    for (const raw of invalids) {
      const result = call(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_REQUEST');
        expect(result.message.length).toBeGreaterThan(0);
      }
    }
  });

  it('replays the stored response for a repeated idempotency key and rejects key reuse with a different payload', () => {
    const { repo, call } = makeHarness();
    repo.saveDraft(makeDraft());

    const first = expectSuccess(
      call({ draftId: 'draft-1', idempotencyKey: 'key-replay', payload: { rows: [9] } }),
    );
    const second = expectSuccess(
      call({ draftId: 'draft-1', idempotencyKey: 'key-replay', payload: { rows: [9] } }),
    );

    expect(first.resultKind).toBe('revised');
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);
    expect(second.revisedAt).toBe(first.revisedAt);
    expect(repo.getDraft('draft-1')?.version).toBe(2);

    const conflict = call({ draftId: 'draft-1', idempotencyKey: 'key-replay', payload: { rows: [10] } });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect(repo.getDraft('draft-1')?.version).toBe(2);
  });

  it('returns DRAFT_NOT_FOUND and VERSION_CONFLICT for missing drafts and stale versions', () => {
    const { repo, call } = makeHarness();

    const missing = call({ draftId: 'nope', idempotencyKey: 'k-missing', payload: {} });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('DRAFT_NOT_FOUND');
    }

    repo.saveDraft(makeDraft({ version: 3 }));
    const stale = call({
      draftId: 'draft-1',
      idempotencyKey: 'k-stale',
      payload: { a: 1 },
      expectedVersion: 2,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.code).toBe('VERSION_CONFLICT');
    }
    expect(repo.getDraft('draft-1')?.version).toBe(3);

    const fresh = expectSuccess(
      call({ draftId: 'draft-1', idempotencyKey: 'k-fresh', payload: { a: 1 }, expectedVersion: 3 }),
    );
    expect(fresh.version).toBe(4);
  });

  it('exposes validateRequest, the service and the default handler', () => {
    const validated = validateRequest({
      draftId: ' draft-1 ',
      idempotencyKey: ' key ',
      payload: { a: 1 },
      expectedVersion: 1,
    });
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.value.draftId).toBe('draft-1');
      expect(validated.value.idempotencyKey).toBe('key');
      expect(validated.value.expectedVersion).toBe(1);
      expect(validated.value.payload).toEqual({ a: 1 });
    }

    const invalid = validateRequest({ draftId: 'draft-1' });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.code).toBe('INVALID_REQUEST');
    }

    const { repo, service } = makeHarness();
    repo.saveDraft(makeDraft());
    const direct = expectSuccess(service.revise({ draftId: 'draft-1', idempotencyKey: 'svc-1', payload: { b: 2 } }));
    expect(direct.receiptId).toBe('receipt-1');
    expect(direct.version).toBe(2);

    const unknownDraft = defaultHandler({ draftId: 'ghost', idempotencyKey: 'ghost-key', payload: {} });
    expect(unknownDraft.ok).toBe(false);
    if (!unknownDraft.ok) {
      expect(unknownDraft.code).toBe('DRAFT_NOT_FOUND');
    }
  });
});
