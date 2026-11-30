import { randomUUID } from 'node:crypto';

export type FileStatus = 'pending' | 'uploading' | 'completed' | 'failed';

export interface FileRecord {
  fileId: string;
  tenantId: string;
  uploaderId: string;
  fileName: string;
  sizeBytes: number;
  checksum: string;
  status: FileStatus;
  storageKey: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CompleteUploadRequest {
  fileId: string;
  tenantId: string;
  uploaderId: string;
  checksum: string;
  sizeBytes: number;
}

export interface CompleteUploadResponse {
  fileId: string;
  status: FileStatus;
  storageKey: string;
  completedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'CHECKSUM_MISMATCH'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

export interface FileRepo {
  findById(fileId: string, tenantId: string): Promise<FileRecord | null>;
  markCompleted(
    fileId: string,
    tenantId: string,
    patch: { storageKey: string; completedAt: string; checksum: string; sizeBytes: number },
  ): Promise<FileRecord>;
}

export interface CompleteUploadDeps {
  repo: FileRepo;
  now?: () => Date;
  newStorageKey?: (fileId: string) => string;
}

const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/;

function invalid(message: string, details?: Record<string, unknown>): HandlerError {
  return { code: 'INVALID_ARGUMENT', message, details };
}

function validate(input: unknown): HandlerResult<CompleteUploadRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: invalid('request body must be an object') };
  }
  const raw = input as Record<string, unknown>;

  const fileId = raw['fileId'];
  if (typeof fileId !== 'string' || !FILE_ID_PATTERN.test(fileId)) {
    return { ok: false, error: invalid('fileId is invalid', { field: 'fileId' }) };
  }

  const tenantId = raw['tenantId'];
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    return { ok: false, error: invalid('tenantId is required', { field: 'tenantId' }) };
  }

  const uploaderId = raw['uploaderId'];
  if (typeof uploaderId !== 'string' || uploaderId.trim().length === 0) {
    return { ok: false, error: invalid('uploaderId is required', { field: 'uploaderId' }) };
  }

  const checksum = raw['checksum'];
  if (typeof checksum !== 'string' || !CHECKSUM_PATTERN.test(checksum)) {
    return { ok: false, error: invalid('checksum must be a 64-char lowercase hex string', { field: 'checksum' }) };
  }

  const sizeBytes = raw['sizeBytes'];
  if (typeof sizeBytes !== 'number' || !Number.isInteger(sizeBytes) || sizeBytes <= 0) {
    return { ok: false, error: invalid('sizeBytes must be a positive integer', { field: 'sizeBytes' }) };
  }

  return {
    ok: true,
    data: { fileId, tenantId, uploaderId, checksum, sizeBytes },
  };
}

export function createCompleteUploadHandler(
  deps: CompleteUploadDeps,
): (input: unknown) => Promise<HandlerResult<CompleteUploadResponse>> {
  const now = deps.now ?? (() => new Date());
  const newStorageKey = deps.newStorageKey ?? ((fileId: string) => `files/${fileId}/${randomUUID()}`);

  return async function completeUpload(input: unknown): Promise<HandlerResult<CompleteUploadResponse>> {
    const parsed = validate(input);
    if (!parsed.ok) {
      return parsed;
    }
    const req = parsed.data;

    let record: FileRecord | null;
    try {
      record = await deps.repo.findById(req.fileId, req.tenantId);
    } catch (err) {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'failed to load file record', details: { cause: String(err) } },
      };
    }

    if (record === null) {
      return { ok: false, error: { code: 'NOT_FOUND', message: `file ${req.fileId} not found` } };
    }

    if (record.uploaderId !== req.uploaderId) {
      return { ok: false, error: { code: 'NOT_FOUND', message: `file ${req.fileId} not found` } };
    }

    if (record.status === 'completed') {
      if (record.checksum !== req.checksum || record.sizeBytes !== req.sizeBytes) {
        return {
          ok: false,
          error: {
            code: 'CHECKSUM_MISMATCH',
            message: 'file already completed with different checksum or size',
            details: { fileId: req.fileId },
          },
        };
      }
      return {
        ok: true,
        data: {
          fileId: record.fileId,
          status: record.status,
          storageKey: record.storageKey ?? newStorageKey(record.fileId),
          completedAt: record.completedAt ?? now().toISOString(),
        },
      };
    }

    if (record.status === 'failed') {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'file upload has failed and cannot be completed', details: { fileId: req.fileId } },
      };
    }

    const completedAt = now().toISOString();
    const storageKey = newStorageKey(req.fileId);

    let updated: FileRecord;
    try {
      updated = await deps.repo.markCompleted(req.fileId, req.tenantId, {
        storageKey,
        completedAt,
        checksum: req.checksum,
        sizeBytes: req.sizeBytes,
      });
    } catch (err) {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'failed to complete upload', details: { cause: String(err) } },
      };
    }

    return {
      ok: true,
      data: {
        fileId: updated.fileId,
        status: updated.status,
        storageKey: updated.storageKey ?? storageKey,
        completedAt: updated.completedAt ?? completedAt,
      },
    };
  };
}

export function createInMemoryFileRepo(seed: FileRecord[] = []): FileRepo {
  const store = new Map<string, FileRecord>();
  for (const rec of seed) {
    store.set(`${rec.tenantId}:${rec.fileId}`, { ...rec });
  }
  return {
    async findById(fileId: string, tenantId: string): Promise<FileRecord | null> {
      const found = store.get(`${tenantId}:${fileId}`);
      return found ? { ...found } : null;
    },
    async markCompleted(
      fileId: string,
      tenantId: string,
      patch: { storageKey: string; completedAt: string; checksum: string; sizeBytes: number },
    ): Promise<FileRecord> {
      const key = `${tenantId}:${fileId}`;
      const existing = store.get(key);
      if (!existing) {
        throw new Error(`file ${fileId} not found`);
      }
      const next: FileRecord = {
        ...existing,
        status: 'completed',
        storageKey: patch.storageKey,
        completedAt: patch.completedAt,
        checksum: patch.checksum,
        sizeBytes: patch.sizeBytes,
        updatedAt: patch.completedAt,
      };
      store.set(key, next);
      return { ...next };
    },
  };
}
