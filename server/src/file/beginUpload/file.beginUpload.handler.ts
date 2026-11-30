import { createHash, randomUUID } from 'node:crypto';

export type BeginUploadRequest = {
  tenantId: string;
  userId: string;
  fileName: string;
  fileSize: number;
  contentType: string;
  checksum?: string;
  idempotencyKey?: string;
};

export type BeginUploadResponse = {
  uploadId: string;
  tenantId: string;
  fileName: string;
  fileSize: number;
  contentType: string;
  chunkSize: number;
  totalChunks: number;
  status: 'pending';
  createdAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_UPLOAD'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export interface UploadSessionRecord {
  uploadId: string;
  tenantId: string;
  userId: string;
  fileName: string;
  fileSize: number;
  contentType: string;
  checksum: string | null;
  chunkSize: number;
  totalChunks: number;
  status: 'pending';
  createdAt: string;
}

export interface UploadRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<UploadSessionRecord | null>;
  insert(record: UploadSessionRecord, idempotencyKey: string | null): Promise<void>;
}

export class InMemoryUploadRepo implements UploadRepo {
  private readonly byIdempotency = new Map<string, UploadSessionRecord>();
  private readonly byUploadId = new Map<string, UploadSessionRecord>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<UploadSessionRecord | null> {
    return this.byIdempotency.get(this.key(tenantId, idempotencyKey)) ?? null;
  }

  async insert(record: UploadSessionRecord, idempotencyKey: string | null): Promise<void> {
    if (this.byUploadId.has(record.uploadId)) {
      throw new Error(`uploadId already exists: ${record.uploadId}`);
    }
    this.byUploadId.set(record.uploadId, record);
    if (idempotencyKey !== null) {
      this.byIdempotency.set(this.key(record.tenantId, idempotencyKey), record);
    }
  }
}

export const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024;
export const MAX_FILE_SIZE = 5 * 1024 * 1024 * 1024;
export const MAX_CHUNKS = 10_000;

const CONTENT_TYPE_RE = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/;
const CHECKSUM_RE = /^[a-fA-F0-9]{32,128}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(req: unknown): HandlerResult<BeginUploadRequest> {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const r = req as Record<string, unknown>;

  if (!isNonEmptyString(r.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(r.userId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'userId is required' };
  }
  if (!isNonEmptyString(r.fileName)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fileName is required' };
  }
  if (r.fileName.length > 512) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fileName too long (max 512)' };
  }
  if (typeof r.fileSize !== 'number' || !Number.isInteger(r.fileSize) || r.fileSize <= 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fileSize must be a positive integer' };
  }
  if (r.fileSize > MAX_FILE_SIZE) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `fileSize exceeds max ${MAX_FILE_SIZE}` };
  }
  if (!isNonEmptyString(r.contentType) || !CONTENT_TYPE_RE.test(r.contentType)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'contentType must be a valid MIME type' };
  }
  if (r.checksum !== undefined && r.checksum !== null) {
    if (typeof r.checksum !== 'string' || !CHECKSUM_RE.test(r.checksum)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'checksum must be hex string (32-128 chars)' };
    }
  }
  if (r.idempotencyKey !== undefined && r.idempotencyKey !== null) {
    if (!isNonEmptyString(r.idempotencyKey) || r.idempotencyKey.length > 128) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey invalid' };
    }
  }

  return {
    ok: true,
    value: {
      tenantId: r.tenantId,
      userId: r.userId,
      fileName: r.fileName,
      fileSize: r.fileSize,
      contentType: r.contentType,
      checksum: typeof r.checksum === 'string' ? r.checksum : undefined,
      idempotencyKey: typeof r.idempotencyKey === 'string' ? r.idempotencyKey : undefined,
    },
  };
}

function toResponse(rec: UploadSessionRecord): BeginUploadResponse {
  return {
    uploadId: rec.uploadId,
    tenantId: rec.tenantId,
    fileName: rec.fileName,
    fileSize: rec.fileSize,
    contentType: rec.contentType,
    chunkSize: rec.chunkSize,
    totalChunks: rec.totalChunks,
    status: rec.status,
    createdAt: rec.createdAt,
  };
}

function computeTotalChunks(fileSize: number, chunkSize: number): number {
  const total = Math.ceil(fileSize / chunkSize);
  return Math.min(Math.max(total, 1), MAX_CHUNKS);
}

export interface HandlerDeps {
  repo: UploadRepo;
  now?: () => Date;
  newId?: () => string;
  chunkSize?: number;
}

export async function beginUpload(
  rawRequest: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<BeginUploadResponse>> {
  const validated = validate(rawRequest);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const chunkSize = deps.chunkSize ?? DEFAULT_CHUNK_SIZE;

  try {
    if (req.idempotencyKey !== undefined) {
      const existing = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (existing !== null) {
        if (
          existing.fileName !== req.fileName ||
          existing.fileSize !== req.fileSize ||
          existing.contentType !== req.contentType
        ) {
          return {
            ok: false,
            code: 'DUPLICATE_UPLOAD',
            message: 'idempotencyKey reused with different payload',
          };
        }
        return { ok: true, value: toResponse(existing) };
      }
    }

    const totalChunks = computeTotalChunks(req.fileSize, chunkSize);
    const record: UploadSessionRecord = {
      uploadId: newId(),
      tenantId: req.tenantId,
      userId: req.userId,
      fileName: req.fileName,
      fileSize: req.fileSize,
      contentType: req.contentType,
      checksum: req.checksum ?? null,
      chunkSize,
      totalChunks,
      status: 'pending',
      createdAt: now().toISOString(),
    };

    await deps.repo.insert(record, req.idempotencyKey ?? null);
    return { ok: true, value: toResponse(record) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, code: 'INTERNAL_ERROR', message };
  }
}

export function fingerprintRequest(req: BeginUploadRequest): string {
  const h = createHash('sha256');
  h.update(`${req.tenantId}|${req.userId}|${req.fileName}|${req.fileSize}|${req.contentType}`);
  return h.digest('hex');
}
