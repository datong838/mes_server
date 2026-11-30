import { describe, it, expect } from 'vitest';
import {
  createPublishDraftHandler,
  InMemoryEmployeeDraftRepo,
  type DraftRecord,
} from './master.employee.publishDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    employeeId: 'emp-1',
    status: 'draft',
    version: 1,
    ...overrides,
  };
}

function fixedDeps(seed: DraftRecord[] = [seedDraft()]) {
  let counter = 0;
  return {
    repo: new InMemoryEmployeeDraftRepo(seed),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `id-${++counter}`,
  };
}

describe('master.employee.publishDraft handler', () => {
  it('publishes a draft successfully (normal path)', async () => {
    const handler = createPublishDraftHandler(fixedDeps());
    const res = await handler({ employeeId: 'emp-1', draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.resultKind).toBe('published');
      expect(res.data.employeeId).toBe('emp-1');
      expect(res.data.draftId).toBe('draft-1');
      expect(res.data.idempotencyKey).toBe('key-1');
      expect(res.data.publishedVersion).toBe(2);
      expect(res.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(res.data.receiptId).toBeTruthy();
    }
  });

  it('rejects invalid arguments', async () => {
    const handler = createPublishDraftHandler(fixedDeps());
    const missingEmployee = await handler({ draftId: 'draft-1' });
    expect(missingEmployee.ok).toBe(false);
    if (!missingEmployee.ok) {
      expect(missingEmployee.code).toBe('INVALID_ARGUMENT');
    }

    const emptyDraft = await handler({ employeeId: 'emp-1', draftId: '   ' });
    expect(emptyDraft.ok).toBe(false);
    if (!emptyDraft.ok) {
      expect(emptyDraft.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same key', async () => {
    const handler = createPublishDraftHandler(fixedDeps());
    const first = await handler({ employeeId: 'emp-1', draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(first.ok).toBe(true);
    const second = await handler({ employeeId: 'emp-1', draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.resultKind).toBe('already_published');
      expect(second.data.receiptId).toBe(first.data.receiptId);
      expect(second.data.publishedVersion).toBe(first.data.publishedVersion);
    }
  });

  it('returns DRAFT_NOT_FOUND when draft does not exist', async () => {
    const handler = createPublishDraftHandler(fixedDeps([]));
    const res = await handler({ employeeId: 'emp-1', draftId: 'missing' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for another draft', async () => {
    const handler = createPublishDraftHandler(
      fixedDeps([seedDraft(), seedDraft({ draftId: 'draft-2' })]),
    );
    const first = await handler({ employeeId: 'emp-1', draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(first.ok).toBe(true);
    const conflict = await handler({ employeeId: 'emp-1', draftId: 'draft-2', idempotencyKey: 'key-1' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
