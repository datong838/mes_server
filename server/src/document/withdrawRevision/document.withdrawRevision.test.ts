import { describe, it, expect } from 'vitest';
import {
  handler,
  withdrawRevision,
  createInMemoryDeps,
  ServiceError,
  type RevisionRecord,
} from './document.withdrawRevision.handler.js';

function seed(): RevisionRecord[] {
  return [
    { documentId: 'doc-1', revisionId: 'rev-1', status: 'published', withdrawnAt: null },
    { documentId: 'doc-1', revisionId: 'rev-2', status: 'withdrawn', withdrawnAt: '2023-12-01T00:00:00.000Z' },
  ];
}

const validReq = {
  documentId: 'doc-1',
  revisionId: 'rev-1',
  operatorId: 'user-9',
  reason: 'superseded',
  idempotencyKey: 'idem-1',
};

describe('document.withdrawRevision', () => {
  it('withdraws a published revision (happy path)', async () => {
    const deps = createInMemoryDeps(seed());
    const res = await handler(deps, validReq);
    expect(res.status).toBe(200);
    if ('code' in res.body) throw new Error('unexpected error');
    expect(res.body.status).toBe('withdrawn');
    expect(res.body.documentId).toBe('doc-1');
    expect(res.body.revisionId).toBe('rev-1');
    expect(res.body.idempotentReplay).toBe(false);
    expect(res.body.withdrawnAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps(seed());
    const res = await handler(deps, { documentId: '', revisionId: 'rev-1', operatorId: 'u', idempotencyKey: 'k' });
    expect(res.status).toBe(400);
    if (!('code' in res.body)) throw new Error('expected error body');
    expect(res.body.code).toBe('INVALID_ARGUMENT');

    await expect(withdrawRevision(deps, null)).rejects.toBeInstanceOf(ServiceError);
    await expect(
      withdrawRevision(deps, { documentId: 'doc-1', revisionId: 'rev-1', operatorId: 'u' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = createInMemoryDeps(seed());
    const first = await withdrawRevision(deps, validReq);
    const second = await withdrawRevision(deps, validReq);
    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.withdrawnAt).toBe(first.withdrawnAt);
    expect(second.revisionId).toBe(first.revisionId);
  });

  it('rejects idempotency key reuse with different payload', async () => {
    const deps = createInMemoryDeps(seed());
    await withdrawRevision(deps, validReq);
    await expect(
      withdrawRevision(deps, { ...validReq, reason: 'different' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('rejects non-withdrawable revision and missing revision', async () => {
    const deps = createInMemoryDeps(seed());
    await expect(
      withdrawRevision(deps, { ...validReq, revisionId: 'rev-2', idempotencyKey: 'idem-2' }),
    ).rejects.toMatchObject({ code: 'REVISION_NOT_WITHDRAWABLE' });
    await expect(
      withdrawRevision(deps, { ...validReq, revisionId: 'rev-x', idempotencyKey: 'idem-3' }),
    ).rejects.toMatchObject({ code: 'REVISION_NOT_FOUND' });
  });
});
