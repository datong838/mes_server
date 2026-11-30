import { randomUUID } from 'node:crypto';

export interface RequestBuildInput {
  pageId: string;
  title: string;
  content: string;
  requestedBy: string;
  requestId?: string;
}

export interface RequestBuildResult {
  buildId: string;
  pageId: string;
  title: string;
  status: 'queued';
  requestedBy: string;
  requestId: string;
  createdAt: string;
}

export interface HandlerError {
  code: string;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface RequestBuildDeps {
  newId?: () => string;
  now?: () => Date;
  saveBuild?: (result: RequestBuildResult) => Promise<void>;
  findByIdempotencyKey?: (key: string) => Promise<RequestBuildResult | null>;
}

function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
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

function validate(input: unknown): RequestBuildInput | HandlerError {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_INPUT', message: 'input must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.pageId)) {
    return { code: 'INVALID_PAGE_ID', message: 'pageId is required' };
  }
  if (!isNonEmptyString(raw.title)) {
    return { code: 'INVALID_TITLE', message: 'title is required' };
  }
  if (typeof raw.content !== 'string') {
    return { code: 'INVALID_CONTENT', message: 'content must be a string' };
  }
  if (!isNonEmptyString(raw.requestedBy)) {
    return { code: 'INVALID_REQUESTED_BY', message: 'requestedBy is required' };
  }
  if (raw.requestId !== undefined && typeof raw.requestId !== 'string') {
    return { code: 'INVALID_REQUEST_ID', message: 'requestId must be a string' };
  }
  return {
    pageId: raw.pageId,
    title: raw.title,
    content: raw.content,
    requestedBy: raw.requestedBy,
    requestId: typeof raw.requestId === 'string' ? raw.requestId : undefined,
  };
}

export async function requestBuild(
  input: unknown,
  deps: RequestBuildDeps = {},
): Promise<HandlerResult<RequestBuildResult>> {
  const validated = validate(input);
  if (isHandlerError(validated)) {
    return { ok: false, error: validated };
  }

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());
  const requestId = validated.requestId ?? newId();

  if (deps.findByIdempotencyKey) {
    const existing = await deps.findByIdempotencyKey(requestId);
    if (existing) {
      return { ok: true, data: existing };
    }
  }

  const result: RequestBuildResult = {
    buildId: newId(),
    pageId: validated.pageId,
    title: validated.title,
    status: 'queued',
    requestedBy: validated.requestedBy,
    requestId,
    createdAt: now().toISOString(),
  };

  if (deps.saveBuild) {
    await deps.saveBuild(result);
  }

  return { ok: true, data: result };
}
