import { createHash } from 'node:crypto';

/**
 * file.commitCleanRevision
 *
 * Commits a "clean" revision of a file: given a file id, a base revision id and
 * a set of content chunks, the service validates the input, checks idempotency
 * (same idempotency key + same payload => same result), verifies the base
 * revision still exists, and persists a new immutable revision.
 *
 * Layering (co-located in this file):
 *   - handler: input validation + orchestration + error codes
 *   - service: business rules (idempotency, revision chaining)
 *   - repo:    data access (in-memory store, swappable for a real DB adapter)
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'FILE_NOT_FOUND'
  | 'BASE_REVISION_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

export interface CommitCleanRevisionRequest {
  fileId: string;
  baseRevisionId: string;
  idempotencyKey: string;
  content: string;
  authorId: string;
}

export interface CommitCleanRevisionResponse {
  revisionId: string;
  fileId: string;
  baseRevisionId: string;
  contentHash: string;
  sizeBytes: number;
  createdAt: string;
  idempotentReplay: boolean;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export interface FileRecord {
  fileId: string;
  ownerId: string;
  deleted: boolean;
}

export interface RevisionRecord {
  revisionId: string;
  fileId: string;
  baseRevisionId: string | null;
  contentHash: string;
  sizeBytes: number;
  authorId: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Repo layer
// ---------------------------------------------------------------------------

export interface FileRepo {
  getFile(fileId: string): Promise<FileRecord | null>;
  getRevision(revisionId: string): Promise<RevisionRecord | null>;
  insertRevision(rev: RevisionRecord): Promise<void>;
  findRevisionByIdempotencyKey(
    fileId: string,
    idempotencyKey: string,
  ): Promise<{ revision: RevisionRecord; payloadHash: string } | null>;
  saveIdempotencyKey(
    fileId: string,
    idempotencyKey: string,
    revisionId: string,
    payloadHash: string,
  ): Promise<void>;
}

export class InMemoryFileRepo implements FileRepo {
  private readonly files = new Map<string, FileRecord>();
  private readonly revisions = new Map<string, RevisionRecord>();
  private readonly idempotency = new Map<
    string,
    { revisionId: string; payloadHash: string }
  >();

  seedFile(file: FileRecord): void {
    this.files.set(file.fileId, { ...file });
  }

  seedRevision(rev: RevisionRecord): void {
    this.revisions.set(rev.revisionId, { ...rev });
  }

  async getFile(fileId: string): Promise<FileRecord | null> {
    const f = this.files.get(fileId);
    return f ? { ...f } : null;
  }

  async getRevision(revisionId: string): Promise<RevisionRecord | null> {
    const r = this.revisions.get(revisionId);
    return r ? { ...r } : null;
  }

  async insertRevision(rev: RevisionRecord): Promise<void> {
    if (this.revisions.has(rev.revisionId)) {
      throw new Error(`revision already exists: ${rev.revisionId}`);
    }
    this.revisions.set(rev.revisionId, { ...rev });
  }

  async findRevisionByIdempotencyKey(
    fileId: string,
    idempotencyKey: string,
  ): Promise<{ revision: RevisionRecord; payloadHash: string } | null> {
    const entry = this.idempotency.get(this.idemKey(fileId, idempotencyKey));
    if (!entry) return null;
    const rev = this.revisions.get(entry.revisionId);
    if (!rev) return null;
    return { revision: { ...rev }, payloadHash: entry.payloadHash };
  }

  async saveIdempotencyKey(
    fileId: string,
    idempotencyKey: string,
    revisionId: string,
    payloadHash: string,
  ): Promise<void> {
    this.idempotency.set(this.idemKey(fileId, idempotencyKey), {
      revisionId,
      payloadHash,
    });
  }

  private idemKey(fileId: string, idempotencyKey: string): string {
    return `${fileId}\u0000${idempotencyKey}`;
  }
}

// ---------------------------------------------------------------------------
// Service layer
// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export const systemClock: Clock = { now: () => new Date() };

export class SequentialIdGenerator implements IdGenerator {
  private counter = 0;
  constructor(private readonly prefix = 'rev') {}
  next(): string {
    this.counter += 1;
    return `${this.prefix}_${this.counter.toString().padStart(6, '0')}`;
  }
}

function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function payloadHashOf(req: CommitCleanRevisionRequest): string {
  return sha256(
    JSON.stringify({
      fileId: req.fileId,
      baseRevisionId: req.baseRevisionId,
      content: req.content,
      authorId: req.authorId,
    }),
  );
}

export class CommitCleanRevisionService {
  constructor(
    private readonly repo: FileRepo,
    private readonly clock: Clock = systemClock,
    private readonly ids: IdGenerator = new SequentialIdGenerator(),
  ) {}

  async commit(
    req: CommitCleanRevisionRequest,
  ): Promise<Result<CommitCleanRevisionResponse>> {
    const payloadHash = payloadHashOf(req);

    // Idempotency: replay returns the previously committed revision.
    const existing = await this.repo.findRevisionByIdempotencyKey(
      req.fileId,
      req.idempotencyKey,
    );
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message:
            'idempotencyKey was already used with a different payload',
        };
      }
      return {
        ok: true,
        value: this.toResponse(existing.revision, true),
      };
    }

    const file = await this.repo.getFile(req.fileId);
    if (!file || file.deleted) {
      return {
        ok: false,
        code: 'FILE_NOT_FOUND',
        message: `file not found: ${req.fileId}`,
      };
    }

    const base = await this.repo.getRevision(req.baseRevisionId);
    if (!base || base.fileId !== req.fileId) {
      return {
        ok: false,
        code: 'BASE_REVISION_NOT_FOUND',
        message: `base revision not found for file: ${req.baseRevisionId}`,
      };
    }

    const contentHash = sha256(req.content);
    const sizeBytes = Buffer.byteLength(req.content, 'utf8');
    const createdAt = this.clock.now().toISOString();
    const revision: RevisionRecord = {
      revisionId: this.ids.next(),
      fileId: req.fileId,
      baseRevisionId: req.baseRevisionId,
      contentHash,
      sizeBytes,
      authorId: req.authorId,
      createdAt,
    };

    await this.repo.insertRevision(revision);
    await this.repo.saveIdempotencyKey(
      req.fileId,
      req.idempotencyKey,
      revision.revisionId,
      payloadHash,
    );

    return { ok: true, value: this.toResponse(revision, false) };
  }

  private toResponse(
    rev: RevisionRecord,
    replay: boolean,
  ): CommitCleanRevisionResponse {
    return {
      revisionId: rev.revisionId,
      fileId: rev.fileId,
      baseRevisionId: rev.baseRevisionId ?? '',
      contentHash: rev.contentHash,
      sizeBytes: rev.sizeBytes,
      createdAt: rev.createdAt,
      idempotentReplay: replay,
    };
  }
}

// ---------------------------------------------------------------------------
// Handler layer
// ---------------------------------------------------------------------------

const MAX_CONTENT_BYTES = 8 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface HandlerDeps {
  service: CommitCleanRevisionService;
}

export function createCommitCleanRevisionHandler(deps: HandlerDeps) {
  return async function commitCleanRevision(
    raw: unknown,
  ): Promise<Result<CommitCleanRevisionResponse>> {
    const parsed = validateRequest(raw);
    if (!parsed.ok) return parsed;
    try {
      return await deps.service.commit(parsed.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, code: 'INTERNAL', message };
    }
  };
}

export function validateRequest(
  raw: unknown,
): Result<CommitCleanRevisionRequest> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'request body must be an object',
    };
  }
  const obj = raw as Record<string, unknown>;

  const fileId = requireId(obj.fileId, 'fileId');
  if (!fileId.ok) return fileId;
  const baseRevisionId = requireId(obj.baseRevisionId, 'baseRevisionId');
  if (!baseRevisionId.ok) return baseRevisionId;
  const idempotencyKey = requireId(obj.idempotencyKey, 'idempotencyKey');
  if (!idempotencyKey.ok) return idempotencyKey;
  const authorId = requireId(obj.authorId, 'authorId');
  if (!authorId.ok) return authorId;

  if (typeof obj.content !== 'string') {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'content must be a string',
    };
  }
  const sizeBytes = Buffer.byteLength(obj.content, 'utf8');
  if (sizeBytes > MAX_CONTENT_BYTES) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `content exceeds max size of ${MAX_CONTENT_BYTES} bytes`,
    };
  }

  return {
    ok: true,
    value: {
      fileId: fileId.value,
      baseRevisionId: baseRevisionId.value,
      idempotencyKey: idempotencyKey.value,
      content: obj.content,
      authorId: authorId.value,
    },
  };
}

function requireId(value: unknown, field: string): Result<string> {
  if (typeof value !== 'string' || value.length === 0) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `${field} must be a non-empty string`,
    };
  }
  if (!ID_PATTERN.test(value)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `${field} contains invalid characters`,
    };
  }
  return { ok: true, value };
}
