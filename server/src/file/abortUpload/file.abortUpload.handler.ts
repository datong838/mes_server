import { createHash } from 'node:crypto';

export type AbortUploadRequest = {
  uploadId: string;
  tenantId: string;
  actorId: string;
  reason?: string;
};

export type AbortUploadResponse = {
  uploadId: string;
  status: 'aborted';
  abortedAt: string;
  idempotent: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UPLOAD_NOT_FOUND'
  | 'UPLOAD_ALREADY_COMPLETED'
  | 'TENANT_MISMATCH'
  | 'INTERNAL_ERROR';

export class AbortUploadError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string, status: number) {
    super(message);
    this.name = 'AbortUploadError';
    this.code = code;
    this.status = status;
  }
}

export type UploadRecord = {
  uploadId: string;
  tenantId: string;
  status: 'pending' | 'completed' | 'aborted';
  abortedAt: string | null;
};

export interface UploadRepo {
  findById(uploadId: string): Promise<UploadRecord | null>;
  markAborted(uploadId: string, abortedAt: string): Promise<UploadRecord>;
}

export class InMemoryUploadRepo implements UploadRepo {
  private readonly store = new Map<string, UploadRecord>();

  seed(record: UploadRecord): void {
    this.store.set(record.uploadId, { ...record });
  }

  async findById(uploadId: string): Promise<UploadRecord | null> {
    const found = this.store.get(uploadId);
    return found ? { ...found } : null;
  }

  async markAborted(uploadId: string, abortedAt: string): Promise<UploadRecord> {
    const found = this.store.get(uploadId);
    if (!found) {
      throw new AbortUploadError('UPLOAD_NOT_FOUND', `upload ${uploadId} not found`, 404);
    }
    const next: UploadRecord = { ...found, status: 'aborted', abortedAt };
    this.store.set(uploadId, next);
    return { ...next };
  }
}

const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const TENANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ACTOR_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_REASON_LENGTH = 512;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateAbortUploadRequest(input: unknown): AbortUploadRequest {
  if (typeof input !== 'object' || input === null) {
    throw new AbortUploadError('INVALID_ARGUMENT', 'request body must be an object', 400);
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.uploadId) || !UPLOAD_ID_PATTERN.test(raw.uploadId)) {
    throw new AbortUploadError(
      'INVALID_ARGUMENT',
      'uploadId must match /^[A-Za-z0-9_-]{8,128}$/',
      400,
    );
  }
  if (!isNonEmptyString(raw.tenantId) || !TENANT_ID_PATTERN.test(raw.tenantId)) {
    throw new AbortUploadError(
      'INVALID_ARGUMENT',
      'tenantId must match /^[A-Za-z0-9_-]{1,64}$/',
      400,
    );
  }
  if (!isNonEmptyString(raw.actorId) || !ACTOR_ID_PATTERN.test(raw.actorId)) {
    throw new AbortUploadError(
      'INVALID_ARGUMENT',
      'actorId must match /^[A-Za-z0-9_.:-]{1,128}$/',
      400,
    );
  }
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || raw.reason.length > MAX_REASON_LENGTH) {
      throw new AbortUploadError(
        'INVALID_ARGUMENT',
        `reason must be a string of at most ${MAX_REASON_LENGTH} characters`,
        400,
      );
    }
  }

  const result: AbortUploadRequest = {
    uploadId: raw.uploadId,
    tenantId: raw.tenantId,
    actorId: raw.actorId,
  };
  if (typeof raw.reason === 'string') {
    result.reason = raw.reason;
  }
  return result;
}

export type Clock = () => Date;

export interface AbortUploadDeps {
  repo: UploadRepo;
  clock?: Clock;
}

export class AbortUploadService {
  private readonly repo: UploadRepo;
  private readonly clock: Clock;

  constructor(deps: AbortUploadDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? (() => new Date());
  }

  async execute(req: AbortUploadRequest): Promise<AbortUploadResponse> {
    const record = await this.repo.findById(req.uploadId);
    if (!record) {
      throw new AbortUploadError('UPLOAD_NOT_FOUND', `upload ${req.uploadId} not found`, 404);
    }
    if (record.tenantId !== req.tenantId) {
      throw new AbortUploadError(
        'TENANT_MISMATCH',
        'upload does not belong to the requesting tenant',
        403,
      );
    }
    if (record.status === 'completed') {
      throw new AbortUploadError(
        'UPLOAD_ALREADY_COMPLETED',
        'upload already completed and cannot be aborted',
        409,
      );
    }
    if (record.status === 'aborted') {
      return {
        uploadId: record.uploadId,
        status: 'aborted',
        abortedAt: record.abortedAt ?? this.clock().toISOString(),
        idempotent: true,
      };
    }

    const abortedAt = this.clock().toISOString();
    const updated = await this.repo.markAborted(req.uploadId, abortedAt);
    return {
      uploadId: updated.uploadId,
      status: 'aborted',
      abortedAt: updated.abortedAt ?? abortedAt,
      idempotent: false,
    };
  }
}

export type HandlerResult =
  | { ok: true; status: number; body: AbortUploadResponse }
  | { ok: false; status: number; body: { code: ErrorCode; message: string } };

export interface AbortUploadHandler {
  handle(input: unknown): Promise<HandlerResult>;
}

export function createAbortUploadHandler(deps: AbortUploadDeps): AbortUploadHandler {
  const service = new AbortUploadService(deps);
  return {
    async handle(input: unknown): Promise<HandlerResult> {
      try {
        const req = validateAbortUploadRequest(input);
        const resp = await service.execute(req);
        return { ok: true, status: 200, body: resp };
      } catch (err) {
        if (err instanceof AbortUploadError) {
          return { ok: false, status: err.status, body: { code: err.code, message: err.message } };
        }
        const message = err instanceof Error ? err.message : 'unexpected error';
        return { ok: false, status: 500, body: { code: 'INTERNAL_ERROR', message } };
      }
    },
  };
}

export function abortUploadRequestFingerprint(req: AbortUploadRequest): string {
  return createHash('sha256')
    .update(`${req.tenantId}:${req.uploadId}:${req.actorId}`)
    .digest('hex');
}
