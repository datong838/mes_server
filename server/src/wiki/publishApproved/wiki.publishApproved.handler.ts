import { randomUUID } from 'node:crypto';

export interface PublishApprovedInput {
  pageId: string;
  approvedBy: string;
  version: number;
  comment?: string;
}

export interface PublishApprovedResult {
  pageId: string;
  version: number;
  status: 'published';
  publishedAt: string;
  publishedBy: string;
  publishId: string;
}

export type HandlerErrorCode =
  | 'INVALID_INPUT'
  | 'PAGE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_PUBLISHED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface WikiPageRecord {
  pageId: string;
  version: number;
  status: 'draft' | 'approved' | 'published';
  approvedBy: string | null;
}

export interface PublishRecord {
  publishId: string;
  pageId: string;
  version: number;
  publishedBy: string;
  publishedAt: string;
}

export interface WikiPublishRepo {
  findPage(pageId: string): Promise<WikiPageRecord | null>;
  findPublishByPageVersion(pageId: string, version: number): Promise<PublishRecord | null>;
  markPublished(pageId: string, version: number, publishedBy: string, publishedAt: string): Promise<void>;
  insertPublish(record: PublishRecord): Promise<void>;
}

export interface HandlerDeps {
  repo: WikiPublishRepo;
  newId?: () => string;
  now?: () => Date;
}

function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && 'code' in v && 'message' in v;
}

function validate(input: unknown): HandlerResult<PublishApprovedResult> | PublishApprovedInput {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'input must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const pageId = raw['pageId'];
  const approvedBy = raw['approvedBy'];
  const version = raw['version'];
  const comment = raw['comment'];

  if (typeof pageId !== 'string' || pageId.trim().length === 0) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'pageId is required' } };
  }
  if (typeof approvedBy !== 'string' || approvedBy.trim().length === 0) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'approvedBy is required' } };
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'version must be a positive integer' } };
  }
  if (comment !== undefined && typeof comment !== 'string') {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'comment must be a string' } };
  }

  const validated: PublishApprovedInput = {
    pageId: pageId.trim(),
    approvedBy: approvedBy.trim(),
    version,
  };
  if (typeof comment === 'string') {
    validated.comment = comment;
  }
  return validated;
}

export function createPublishApprovedHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function publishApproved(input: unknown): Promise<HandlerResult<PublishApprovedResult>> {
    const validated = validate(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<PublishApprovedResult>;
    }
    const req = validated as PublishApprovedInput;

    try {
      const page = await deps.repo.findPage(req.pageId);
      if (page === null) {
        return { ok: false, error: { code: 'PAGE_NOT_FOUND', message: `page ${req.pageId} not found` } };
      }
      if (page.version !== req.version) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: `expected version ${page.version}, got ${req.version}`,
          },
        };
      }

      const existing = await deps.repo.findPublishByPageVersion(req.pageId, req.version);
      if (existing !== null) {
        return {
          ok: true,
          data: {
            pageId: existing.pageId,
            version: existing.version,
            status: 'published',
            publishedAt: existing.publishedAt,
            publishedBy: existing.publishedBy,
            publishId: existing.publishId,
          },
        };
      }

      if (page.status === 'published') {
        return {
          ok: false,
          error: { code: 'ALREADY_PUBLISHED', message: `page ${req.pageId} already published` },
        };
      }

      const publishedAt = now().toISOString();
      const record: PublishRecord = {
        publishId: newId(),
        pageId: req.pageId,
        version: req.version,
        publishedBy: req.approvedBy,
        publishedAt,
      };

      await deps.repo.markPublished(req.pageId, req.version, req.approvedBy, publishedAt);
      await deps.repo.insertPublish(record);

      return {
        ok: true,
        data: {
          pageId: record.pageId,
          version: record.version,
          status: 'published',
          publishedAt: record.publishedAt,
          publishedBy: record.publishedBy,
          publishId: record.publishId,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export function isPublishApprovedError<T>(v: T | HandlerError): v is HandlerError {
  return isHandlerError(v);
}
