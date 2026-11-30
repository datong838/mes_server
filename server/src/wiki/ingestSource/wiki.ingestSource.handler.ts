import { randomUUID } from 'node:crypto';

export interface IngestSourceRequest {
  sourceId: string;
  title: string;
  content: string;
  mimeType?: string;
  tags?: string[];
  actorId?: string;
}

export interface IngestSourceResult {
  documentId: string;
  sourceId: string;
  title: string;
  version: number;
  chunkCount: number;
  status: 'ingested';
  ingestedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_INPUT'
  | 'DUPLICATE_SOURCE'
  | 'REPO_FAILURE';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface IngestSourceRecord {
  documentId: string;
  sourceId: string;
  title: string;
  content: string;
  mimeType: string;
  tags: string[];
  actorId: string;
  version: number;
  chunkCount: number;
  ingestedAt: string;
}

export interface IngestSourceRepo {
  findBySourceId(sourceId: string): Promise<IngestSourceRecord | null>;
  insert(record: IngestSourceRecord): Promise<void>;
}

export interface IngestSourceDeps {
  repo: IngestSourceRepo;
  newId?: () => string;
  now?: () => Date;
}

const MAX_TITLE_LENGTH = 512;
const MAX_CONTENT_LENGTH = 5_000_000;
const CHUNK_SIZE = 1000;

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeTags(raw: unknown): string[] | HandlerError {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return { code: 'INVALID_INPUT', message: 'tags must be an array of strings' };
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { code: 'INVALID_INPUT', message: 'tags must be an array of strings' };
    }
    const trimmed = item.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

function validate(
  input: unknown,
): IngestSourceRequest | HandlerError {
  if (input === null || typeof input !== 'object') {
    return { code: 'INVALID_INPUT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.sourceId)) {
    return { code: 'INVALID_INPUT', message: 'sourceId is required' };
  }
  if (!isNonEmptyString(raw.title)) {
    return { code: 'INVALID_INPUT', message: 'title is required' };
  }
  if (raw.title.length > MAX_TITLE_LENGTH) {
    return {
      code: 'INVALID_INPUT',
      message: `title exceeds max length ${MAX_TITLE_LENGTH}`,
    };
  }
  if (typeof raw.content !== 'string' || raw.content.length === 0) {
    return { code: 'INVALID_INPUT', message: 'content is required' };
  }
  if (raw.content.length > MAX_CONTENT_LENGTH) {
    return {
      code: 'INVALID_INPUT',
      message: `content exceeds max length ${MAX_CONTENT_LENGTH}`,
    };
  }
  if (raw.mimeType !== undefined && typeof raw.mimeType !== 'string') {
    return { code: 'INVALID_INPUT', message: 'mimeType must be a string' };
  }
  if (raw.actorId !== undefined && typeof raw.actorId !== 'string') {
    return { code: 'INVALID_INPUT', message: 'actorId must be a string' };
  }

  const tags = normalizeTags(raw.tags);
  if (isMoldError(tags)) {
    return tags;
  }

  const req: IngestSourceRequest = {
    sourceId: raw.sourceId.trim(),
    title: raw.title.trim(),
    content: raw.content,
    tags,
  };
  if (typeof raw.mimeType === 'string' && raw.mimeType.trim().length > 0) {
    req.mimeType = raw.mimeType.trim();
  }
  if (typeof raw.actorId === 'string' && raw.actorId.trim().length > 0) {
    req.actorId = raw.actorId.trim();
  }
  return req;
}

function countChunks(content: string): number {
  if (content.length === 0) {
    return 0;
  }
  return Math.ceil(content.length / CHUNK_SIZE);
}

export function createIngestSourceHandler(deps: IngestSourceDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function ingestSource(
    input: unknown,
  ): Promise<HandlerResult<IngestSourceResult>> {
    const validated = validate(input);
    if (isMoldError(validated)) {
      return { ok: false, error: validated };
    }

    try {
      const existing = await deps.repo.findBySourceId(validated.sourceId);
      if (existing !== null) {
        return {
          ok: false,
          error: {
            code: 'DUPLICATE_SOURCE',
            message: `source ${validated.sourceId} already ingested`,
            details: { documentId: existing.documentId },
          },
        };
      }

      const ingestedAt = now().toISOString();
      const record: IngestSourceRecord = {
        documentId: newId(),
        sourceId: validated.sourceId,
        title: validated.title,
        content: validated.content,
        mimeType: validated.mimeType ?? 'text/plain',
        tags: validated.tags ?? [],
        actorId: validated.actorId ?? 'system',
        version: 1,
        chunkCount: countChunks(validated.content),
        ingestedAt,
      };

      await deps.repo.insert(record);

      return {
        ok: true,
        data: {
          documentId: record.documentId,
          sourceId: record.sourceId,
          title: record.title,
          version: record.version,
          chunkCount: record.chunkCount,
          status: 'ingested',
          ingestedAt: record.ingestedAt,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown repo failure';
      return {
        ok: false,
        error: { code: 'REPO_FAILURE', message },
      };
    }
  };
}

export type IngestSourceHandler = ReturnType<typeof createIngestSourceHandler>;
