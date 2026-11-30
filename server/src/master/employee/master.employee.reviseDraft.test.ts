import { describe, expect, it } from 'vitest';
import {
  createInMemoryReviseDraftRepo,
  createReviseDraftHandler,
  isReviseDraftError,
  type EmployeeDraftRecord,
  type ReviseDraftResponse,
} from './master.employee.reviseDraft.handler.js';

function seedDraft(): EmployeeDraftRecord {
  return {
    employeeId: 'emp-1',
    draftId: 'draft-1',
    version: 1,
    name: 'Alice',
    email: 'alice@example.com',
    phone: '13800000000',
    departmentId: 'dept-1',
    title: 'Engineer',
  };
}

function makeHandler() {
  let counter = 0;
  const repo = createInMemoryReviseDraftRepo([seedDraft()]);
  const handler = createReviseDraftHandler({
    repo,
    newId: () => `id-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
  return { handler, repo };
}

describe('master.employee.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const { handler, repo } = makeHandler();
    const res = await handler({
      employeeId: 'emp-1',
      draftId: 'draft-1',
      expectedVersion: 1,
      patch: { name: 'Alice Smith', title: 'Senior Engineer' },
      idempotencyKey: 'key-1',
    });

    expect(isReviseDraftError(res)).toBe(false);
    const ok = res as ReviseDraftResponse;
    expect(ok.ok).toBe(true);
    expect(ok.resultKind).toBe('revised');
    expect(ok.version).toBe(2);
    expect(ok.idempotencyKey).toBe('key-1');
    expect(typeof ok.receiptId).toBe('string');

    const stored = await repo.findDraft('emp-1', 'draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.name).toBe('Alice Smith');
    expect(stored?.title).toBe('Senior Engineer');
    expect(stored?.email).toBe('alice@example.com');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeHandler();

    const missing = await handler(null);
    expect(isReviseDraftError(missing)).toBe(true);
    if (isReviseDraftError(missing)) {
      expect(missing.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({
      employeeId: 'emp-1',
      draftId: 'draft-1',
      expectedVersion: 0,
      patch: { name: 'X' },
    });
    expect(isReviseDraftError(badVersion)).toBe(true);
    if (isReviseDraftError(badVersion)) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const emptyPatch = await handler({
      employeeId: 'emp-1',
      draftId: 'draft-1',
      expectedVersion: 1,
      patch: {},
    });
    expect(isReviseDraftError(emptyPatch)).toBe(true);
    if (isReviseDraftError(emptyPatch)) {
      expect(emptyPatch.code).toBe('INVALID_ARGUMENT');
    }

    const badEmail = await handler({
      employeeId: 'emp-1',
      draftId: 'draft-1',
      expectedVersion: 1,
      patch: { email: 'not-an-email' },
    });
    expect(isReviseDraftError(badEmail)).toBe(true);
    if (isReviseDraftError(badEmail)) {
      expect(badEmail.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler, repo } = makeHandler();
    const req = {
      employeeId: 'emp-1',
      draftId: 'draft-1',
      expectedVersion: 1,
      patch: { name: 'Bob' },
      idempotencyKey: 'dup-key',
    };

    const first = await handler(req);
    const second = await handler(req);

    expect(isReviseDraftError(first)).toBe(false);
    expect(isReviseDraftError(second)).toBe(false);
    const a = first as ReviseDraftResponse;
    const b = second as ReviseDraftResponse;
    expect(b.receiptId).toBe(a.receiptId);
    expect(b.version).toBe(a.version);

    const stored = await repo.findDraft('emp-1', 'draft-1');
    expect(stored?.version).toBe(2);
    expect(stored?.name).toBe('Bob');
  });

  it('reports version conflict and missing draft', async () => {
    const { handler } = makeHandler();

    const conflict = await handler({
      employeeId: 'emp-1',
      draftId: 'draft-1',
      expectedVersion: 5,
      patch: { name: 'Carol' },
    });
    expect(isReviseDraftError(conflict)).toBe(true);
    if (isReviseDraftError(conflict)) {
      expect(conflict.code).toBe('VERSION_CONFLICT');
    }

    const notFound = await handler({
      employeeId: 'emp-1',
      draftId: 'missing',
      expectedVersion: 1,
      patch: { name: 'Dave' },
    });
    expect(isReviseDraftError(notFound)).toBe(true);
    if (isReviseDraftError(notFound)) {
      expect(notFound.code).toBe('NOT_FOUND');
    }
  });
});
