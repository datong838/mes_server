import { describe, it, expect, beforeEach } from 'vitest';
import {
  createSubmitForApprovalHandler,
  InMemoryDraftRepo,
  InMemoryIdempotencyStore,
  type DraftRecord,
  type Clock,
} from './draft.submitForApproval.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function fixedClock(): Clock {
  return { now: () => FIXED_NOW };
}

function makeDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    id: 'draft-1',
    tenantId: 'tenant-1',
    title: 'My Draft',
    status: 'draft',
    version: 1,
    submittedAt: null,
    submittedBy: null,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

let repo: InMemoryDraftRepo;
let idempotency: InMemoryIdempotencyStore;
let handler: ReturnType<typeof createSubmitForApprovalHandler>;

beforeEach(() => {
  repo = new InMemoryDraftRepo();
  idempotency = new InMemoryIdempotencyStore();
  handler = createSubmitForApprovalHandler({ repo, idempotency, clock: fixedClock() });
});

describe('draft.submitForApproval handler', () => {
  it('submits a draft successfully (happy path)', async () => {
    repo.seed(makeDraft());

    const result = await handler({
      draftId: 'draft-1',
      tenantId: 'tenant-1',
      operatorId: 'user-1',
      expectedVersion: 1,
      comment: 'please review',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({
      draftId: 'draft-1',
      status: 'pending_approval',
      version: 2,
      submittedAt: FIXED_NOW.toISOString(),
      submittedBy: 'user-1',
    });

    const persisted = await repo.findById('tenant-1', 'draft-1');
    expect(persisted?.status).toBe('pending_approval');
    expect(persisted?.version).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const missing = await handler({ tenantId: 'tenant-1', operatorId: 'user-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler({
      draftId: 'draft-1',
      tenantId: 'tenant-1',
      operatorId: 'user-1',
      expectedVersion: 0,
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    repo.seed(makeDraft());
    const req = { draftId: 'draft-1', tenantId: 'tenant-1', operatorId: 'user-1' };

    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);

    const persisted = await repo.findById('tenant-1', 'draft-1');
    expect(persisted?.version).toBe(2);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const result = await handler({ draftId: 'missing', tenantId: 'tenant-1', operatorId: 'user-1' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('returns VERSION_CONFLICT on stale expectedVersion', async () => {
    repo.seed(makeDraft({ version: 3 }));
    const result = await handler({
      draftId: 'draft-1',
      tenantId: 'tenant-1',
      operatorId: 'user-1',
      expectedVersion: 1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('VERSION_CONFLICT');
  });

  it('returns INVALID_STATE_TRANSITION for approved draft', async () => {
    repo.seed(makeDraft({ status: 'approved', version: 4 }));
    const result = await handler({ draftId: 'draft-1', tenantId: 'tenant-1', operatorId: 'user-1' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_STATE_TRANSITION');
  });
});
