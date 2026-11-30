import { describe, expect, it } from 'vitest';
import {
  AbortUploadService,
  InMemoryUploadRepo,
  abortUploadRequestFingerprint,
  createAbortUploadHandler,
  validateAbortUploadRequest,
  type UploadRecord,
} from './file.abortUpload.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeRepo(record?: Partial<UploadRecord>): InMemoryUploadRepo {
  const repo = new InMemoryUploadRepo();
  repo.seed({
    uploadId: 'upload_abc12345',
    tenantId: 'tenant_1',
    status: 'pending',
    abortedAt: null,
    ...record,
  });
  return repo;
}

function makeHandler(repo: InMemoryUploadRepo) {
  return createAbortUploadHandler({ repo, clock: () => FIXED_NOW });
}

const validInput = {
  uploadId: 'upload_abc12345',
  tenantId: 'tenant_1',
  actorId: 'user_1',
  reason: 'user cancelled',
};

describe('file.abortUpload handler', () => {
  it('aborts a pending upload (happy path)', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const result = await handler.handle(validInput);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
      expect(result.body.uploadId).toBe('upload_abc12345');
      expect(result.body.status).toBe('aborted');
      expect(result.body.abortedAt).toBe(FIXED_NOW.toISOString());
      expect(result.body.idempotent).toBe(false);
    }
    const stored = await repo.findById('upload_abc12345');
    expect(stored?.status).toBe('aborted');
  });

  it('rejects invalid parameters with INVALID_ARGUMENT', async () => {
    const handler = makeHandler(makeRepo());

    const missing = await handler.handle({ tenantId: 'tenant_1', actorId: 'user_1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('INVALID_ARGUMENT');
    }

    const badId = await handler.handle({ ...validInput, uploadId: 'bad id!' });
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.body.code).toBe('INVALID_ARGUMENT');
    }

    const badReason = await handler.handle({ ...validInput, reason: 'x'.repeat(513) });
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) {
      expect(badReason.body.code).toBe('INVALID_ARGUMENT');
    }

    expect(() => validateAbortUploadRequest(null)).toThrowError(/must be an object/);
  });

  it('is idempotent on repeated abort submissions', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const first = await handler.handle(validInput);
    const second = await handler.handle(validInput);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.body.idempotent).toBe(false);
      expect(second.body.idempotent).toBe(true);
      expect(second.body.abortedAt).toBe(first.body.abortedAt);
    }
  });

  it('returns UPLOAD_NOT_FOUND for unknown upload', async () => {
    const handler = makeHandler(makeRepo());
    const result = await handler.handle({ ...validInput, uploadId: 'upload_missing1' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.body.code).toBe('UPLOAD_NOT_FOUND');
    }
  });

  it('rejects tenant mismatch and completed uploads', async () => {
    const mismatch = await makeHandler(makeRepo()).handle({ ...validInput, tenantId: 'tenant_2' });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.status).toBe(403);
      expect(mismatch.body.code).toBe('TENANT_MISMATCH');
    }

    const completed = await makeHandler(makeRepo({ status: 'completed' })).handle(validInput);
    expect(completed.ok).toBe(false);
    if (!completed.ok) {
      expect(completed.status).toBe(409);
      expect(completed.body.code).toBe('UPLOAD_ALREADY_COMPLETED');
    }
  });

  it('service and fingerprint helpers behave deterministically', async () => {
    const repo = makeRepo();
    const service = new AbortUploadService({ repo, clock: () => FIXED_NOW });
    const req = validateAbortUploadRequest(validInput);
    const resp = await service.execute(req);
    expect(resp.status).toBe('aborted');
    expect(abortUploadRequestFingerprint(req)).toBe(abortUploadRequestFingerprint(req));
    expect(abortUploadRequestFingerprint(req)).toHaveLength(64);
  });
});
