import { describe, expect, it } from 'vitest';
import {
  createCompleteUploadHandler,
  createInMemoryFileRepo,
  isHandlerError,
  type CompleteUploadRequest,
  type FileRecord,
} from './file.completeUpload.handler.js';

const CHECKSUM = 'a'.repeat(64);
const OTHER_CHECKSUM = 'b'.repeat(64);

function makeRecord(overrides: Partial<FileRecord> = {}): FileRecord {
  return {
    fileId: 'file_abc12345',
    tenantId: 'tenant_1',
    uploaderId: 'user_1',
    fileName: 'report.pdf',
    sizeBytes: 1024,
    checksum: CHECKSUM,
    status: 'uploading',
    storageKey: null,
    completedAt: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRequest(overrides: Partial<CompleteUploadRequest> = {}): CompleteUploadRequest {
  return {
    fileId: 'file_abc12345',
    tenantId: 'tenant_1',
    uploaderId: 'user_1',
    checksum: CHECKSUM,
    sizeBytes: 1024,
    ...overrides,
  };
}

const FIXED_NOW = new Date('2024-02-01T10:00:00.000Z');

function buildHandler(seed: FileRecord[] = [makeRecord()]) {
  const repo = createInMemoryFileRepo(seed);
  const handler = createCompleteUploadHandler({
    repo,
    now: () => FIXED_NOW,
    newStorageKey: (fileId: string) => `files/${fileId}/key-1`,
  });
  return { repo, handler };
}

describe('file.completeUpload handler', () => {
  it('completes an uploading file (normal path)', async () => {
    const { handler } = buildHandler();
    const result = await handler(makeRequest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.fileId).toBe('file_abc12345');
      expect(result.data.status).toBe('completed');
      expect(result.data.storageKey).toBe('files/file_abc12345/key-1');
      expect(result.data.completedAt).toBe(FIXED_NOW.toISOString());
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const badChecksum = await handler(makeRequest({ checksum: 'not-hex' }));
    expect(badChecksum.ok).toBe(false);
    if (!badChecksum.ok) {
      expect(badChecksum.error.code).toBe('INVALID_ARGUMENT');
      expect(badChecksum.error.details?.['field']).toBe('checksum');
    }

    const badSize = await handler(makeRequest({ sizeBytes: -5 }));
    expect(badSize.ok).toBe(false);
    if (!badSize.ok) {
      expect(badSize.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission', async () => {
    const { handler } = buildHandler();
    const first = await handler(makeRequest());
    const second = await handler(makeRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
  });

  it('returns NOT_FOUND for unknown file', async () => {
    const { handler } = buildHandler([]);
    const result = await handler(makeRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('returns CHECKSUM_MISMATCH when re-completing with different checksum', async () => {
    const { handler } = buildHandler([
      makeRecord({ status: 'completed', storageKey: 'files/file_abc12345/key-1', completedAt: FIXED_NOW.toISOString() }),
    ]);
    const result = await handler(makeRequest({ checksum: OTHER_CHECKSUM }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CHECKSUM_MISMATCH');
    }
  });

  it('narrows handler errors via generic type guard', () => {
    const err = { code: 'NOT_FOUND', message: 'x' } as const;
    const value: unknown = err;
    expect(isHandlerError(value)).toBe(true);
    expect(isHandlerError('plain')).toBe(false);
  });
});
