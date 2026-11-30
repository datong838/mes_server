import { describe, expect, it } from 'vitest';
import {
  createInMemoryFileRepo,
  createInMemoryReadGrantRepo,
  handleFileRequestReadGrant,
  validateFileRequestReadGrantRequest,
  type FileRequestReadGrantDeps,
} from './file.requestReadGrant.handler.js';

function makeDeps(): FileRequestReadGrantDeps {
  let counter = 0;
  return {
    fileRepo: createInMemoryFileRepo([
      { fileId: 'file_001', ownerId: 'user_owner', deleted: false },
      { fileId: 'file_deleted', ownerId: 'user_owner', deleted: true },
    ]),
    readGrantRepo: createInMemoryReadGrantRepo(),
    clock: () => new Date('2024-01-01T00:00:00.000Z'),
    idGenerator: () => `grant_${++counter}`,
  };
}

describe('file.requestReadGrant', () => {
  it('creates a pending read grant on the happy path', async () => {
    const deps = makeDeps();
    const result = await handleFileRequestReadGrant(
      {
        fileId: 'file_001',
        requesterId: 'user_requester',
        reason: 'need to review',
        requestedTtlSeconds: 600,
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.grantId).toBe('grant_1');
    expect(result.value.fileId).toBe('file_001');
    expect(result.value.requesterId).toBe('user_requester');
    expect(result.value.status).toBe('pending');
    expect(result.value.requestedTtlSeconds).toBe(600);
    expect(result.value.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    const missingFile = await handleFileRequestReadGrant(
      { requesterId: 'user_requester' },
      deps,
    );
    expect(missingFile.ok).toBe(false);
    if (!missingFile.ok) {
      expect(missingFile.code).toBe('INVALID_ARGUMENT');
    }

    const badTtl = await handleFileRequestReadGrant(
      { fileId: 'file_001', requesterId: 'user_requester', requestedTtlSeconds: -5 },
      deps,
    );
    expect(badTtl.ok).toBe(false);
    if (!badTtl.ok) {
      expect(badTtl.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handleFileRequestReadGrant('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('returns DUPLICATE_REQUEST on repeated submission (idempotency guard)', async () => {
    const deps = makeDeps();
    const payload = { fileId: 'file_001', requesterId: 'user_requester' };

    const first = await handleFileRequestReadGrant(payload, deps);
    expect(first.ok).toBe(true);

    const second = await handleFileRequestReadGrant(payload, deps);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.code).toBe('DUPLICATE_REQUEST');
    }
  });

  it('returns FILE_NOT_FOUND for missing or deleted files', async () => {
    const deps = makeDeps();

    const missing = await handleFileRequestReadGrant(
      { fileId: 'file_unknown', requesterId: 'user_requester' },
      deps,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('FILE_NOT_FOUND');
    }

    const deleted = await handleFileRequestReadGrant(
      { fileId: 'file_deleted', requesterId: 'user_requester' },
      deps,
    );
    expect(deleted.ok).toBe(false);
    if (!deleted.ok) {
      expect(deleted.code).toBe('FILE_NOT_FOUND');
    }
  });

  it('validator applies default TTL and trims nothing but keeps reason', () => {
    const ok = validateFileRequestReadGrantRequest({
      fileId: 'file_001',
      requesterId: 'user_requester',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.requestedTtlSeconds).toBe(3600);
      expect(ok.value.reason).toBeUndefined();
    }

    const tooLong = validateFileRequestReadGrantRequest({
      fileId: 'file_001',
      requesterId: 'user_requester',
      reason: 'x'.repeat(1025),
    });
    expect(tooLong.ok).toBe(false);
  });
});
