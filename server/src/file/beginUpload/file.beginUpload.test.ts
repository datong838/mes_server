import { describe, expect, it } from 'vitest';
import {
  beginUpload,
  DEFAULT_CHUNK_SIZE,
  InMemoryUploadRepo,
  type HandlerDeps,
} from './file.beginUpload.handler.js';

function makeDeps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  let counter = 0;
  return {
    repo: new InMemoryUploadRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `upload-${++counter}`,
    ...overrides,
  };
}

const validRequest = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  fileName: 'report.pdf',
  fileSize: 12 * 1024 * 1024,
  contentType: 'application/pdf',
  checksum: 'a'.repeat(64),
  idempotencyKey: 'idem-1',
};

describe('file.beginUpload', () => {
  it('creates an upload session on the happy path', async () => {
    const deps = makeDeps();
    const result = await beginUpload(validRequest, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.uploadId).toBe('upload-1');
    expect(result.value.status).toBe('pending');
    expect(result.value.chunkSize).toBe(DEFAULT_CHUNK_SIZE);
    expect(result.value.totalChunks).toBe(3);
    expect(result.value.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const badSize = await beginUpload({ ...validRequest, fileSize: -1 }, deps);
    expect(badSize.ok).toBe(false);
    if (!badSize.ok) expect(badSize.code).toBe('INVALID_ARGUMENT');

    const badType = await beginUpload({ ...validRequest, contentType: 'not-a-mime' }, deps);
    expect(badType.ok).toBe(false);
    if (!badType.ok) expect(badType.code).toBe('INVALID_ARGUMENT');

    const missing = await beginUpload({ fileName: 'x' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const first = await beginUpload(validRequest, deps);
    const second = await beginUpload(validRequest, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.uploadId).toBe(first.value.uploadId);
    }
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = makeDeps();
    const first = await beginUpload(validRequest, deps);
    expect(first.ok).toBe(true);
    const conflict = await beginUpload({ ...validRequest, fileName: 'other.pdf' }, deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('DUPLICATE_UPLOAD');
  });
});
