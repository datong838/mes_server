import { describe, expect, it } from 'vitest';
import {
  createHandler,
  createInMemoryDeps,
  type ReviseDraftRequest,
  type WageSharingDraft,
} from './rule.wageSharing.reviseDraft.handler.js';

function seedDraft(overrides: Partial<WageSharingDraft> = {}): WageSharingDraft {
  return {
    draftId: 'draft-1',
    version: 1,
    name: 'Default Wage Sharing',
    effectiveFrom: '2024-01-01',
    effectiveTo: '2024-12-31',
    rules: [
      { roleCode: 'waiter', ratio: 0.6 },
      { roleCode: 'chef', ratio: 0.4 },
    ],
    status: 'draft',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    operatorId: 'op-1',
    patch: { name: 'Revised Wage Sharing' },
    ...overrides,
  };
}

function makeHandler(seed: WageSharingDraft[] = [seedDraft()]) {
  let counter = 0;
  const deps = createInMemoryDeps(seed);
  deps.newId = () => `receipt-${++counter}`;
  deps.clock = { now: () => '2024-06-01T00:00:00.000Z' };
  return createHandler(deps);
}

describe('rule.wageSharing.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const handler = makeHandler();
    const res = await handler(baseRequest());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('revised');
    expect(res.value.receiptId).toBe('receipt-1');
    expect(res.value.idempotencyKey).toBe('idem-1');
    expect(res.value.draft.name).toBe('Revised Wage Sharing');
    expect(res.value.draft.version).toBe(2);
    expect(res.value.draft.updatedAt).toBe('2024-06-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const handler = makeHandler();
    const badVersion = await handler(baseRequest({ expectedVersion: 0 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const badRules = await handler(
      baseRequest({ patch: { rules: [{ roleCode: 'waiter', ratio: 0.5 }] } }),
    );
    expect(badRules.ok).toBe(false);
    if (!badRules.ok) expect(badRules.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(baseRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const handler = makeHandler();
    const first = await handler(baseRequest());
    expect(first.ok).toBe(true);
    const second = await handler(baseRequest());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.draft.version).toBe(first.value.draft.version);
  });

  it('reports version conflict and missing draft', async () => {
    const handler = makeHandler();
    const conflict = await handler(baseRequest({ expectedVersion: 5 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const missing = await handler(baseRequest({ draftId: 'nope' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('DRAFT_NOT_FOUND');
  });
});
