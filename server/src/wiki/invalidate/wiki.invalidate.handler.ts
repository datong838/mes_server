import { randomUUID } from 'node:crypto';

export interface WikiInvalidateRequest {
  wikiId: string;
  reason?: string;
  requestId?: string;
}

export interface WikiInvalidateResponse {
  wikiId: string;
  invalidated: boolean;
  invalidatedAt: string;
  requestId: string;
}

export type WikiInvalidateErrorCode =
  | 'INVALID_ARGUMENT'
  | 'WIKI_NOT_FOUND'
  | 'ALREADY_INVALIDATED';

export interface WikiInvalidateError {
  code: WikiInvalidateErrorCode;
  message: string;
}

export type WikiInvalidateResult =
  | { ok: true; value: WikiInvalidateResponse }
  | { ok: false; error: WikiInvalidateError };

export interface WikiRecord {
  wikiId: string;
  invalidated: boolean;
  invalidatedAt: string | null;
}

export interface WikiInvalidateRepo {
  findById(wikiId: string): Promise<WikiRecord | null>;
  markInvalidated(wikiId: string, invalidatedAt: string): Promise<void>;
}

export interface WikiInvalidateDeps {
  repo: WikiInvalidateRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isWikiInvalidateError<T>(v: T | WikiInvalidateError): v is WikiInvalidateError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): WikiInvalidateResult | WikiInvalidateRequest {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.wikiId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'wikiId is required and must be a non-empty string' },
    };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string when provided' },
    };
  }
  if (raw.requestId !== undefined && typeof raw.requestId !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a string when provided' },
    };
  }
  const req: WikiInvalidateRequest = { wikiId: raw.wikiId.trim() };
  if (typeof raw.reason === 'string') {
    req.reason = raw.reason;
  }
  if (typeof raw.requestId === 'string') {
    req.requestId = raw.requestId;
  }
  return req;
}

export async function invalidateWiki(
  deps: WikiInvalidateDeps,
  input: unknown,
): Promise<WikiInvalidateResult> {
  const validated = validateRequest(input);
  if ('ok' in validated) {
    return validated;
  }
  const req = validated;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());
  const requestId = req.requestId ?? newId();

  const record = await deps.repo.findById(req.wikiId);
  if (record === null) {
    return {
      ok: false,
      error: { code: 'WIKI_NOT_FOUND', message: `wiki not found: ${req.wikiId}` },
    };
  }

  if (record.invalidated) {
    return {
      ok: false,
      error: {
        code: 'ALREADY_INVALIDATED',
        message: `wiki already invalidated: ${req.wikiId}`,
      },
    };
  }

  const invalidatedAt = now().toISOString();
  await deps.repo.markInvalidated(req.wikiId, invalidatedAt);

  return {
    ok: true,
    value: {
      wikiId: req.wikiId,
      invalidated: true,
      invalidatedAt,
      requestId,
    },
  };
}

export function createWikiInvalidateHandler(deps: WikiInvalidateDeps) {
  return async function handler(input: unknown): Promise<WikiInvalidateResult> {
    return invalidateWiki(deps, input);
  };
}
