import { randomUUID } from 'node:crypto';

export interface ReviseDraftRequest {
  draftId: string;
  editorId: string;
  title?: string;
  content?: string;
  summary?: string;
  expectedRevision: number;
}

export interface ReviseDraftResult {
  draftId: string;
  revision: number;
  title: string;
  content: string;
  summary: string;
  editorId: string;
  updatedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'FORBIDDEN';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  revision: number;
  title: string;
  content: string;
  summary: string;
  editorId: string;
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | null>;
  save(record: DraftRecord): Promise<DraftRecord>;
}

export interface ReviseDraftDeps {
  repo: DraftRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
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

function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function validate(input: unknown): ReviseDraftRequest | HandlerError {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(raw.editorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'editorId is required' };
  }
  if (!isNonNegativeInteger(raw.expectedRevision)) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer' };
  }
  if (raw.title !== undefined && typeof raw.title !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'title must be a string' };
  }
  if (raw.content !== undefined && typeof raw.content !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'content must be a string' };
  }
  if (raw.summary !== undefined && typeof raw.summary !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'summary must be a string' };
  }
  if (
    raw.title === undefined &&
    raw.content === undefined &&
    raw.summary === undefined
  ) {
    return { code: 'INVALID_ARGUMENT', message: 'at least one of title/content/summary is required' };
  }
  const req: ReviseDraftRequest = {
    draftId: raw.draftId,
    editorId: raw.editorId,
    expectedRevision: raw.expectedRevision,
  };
  if (typeof raw.title === 'string') {
    req.title = raw.title;
  }
  if (typeof raw.content === 'string') {
    req.content = raw.content;
  }
  if (typeof raw.summary === 'string') {
    req.summary = raw.summary;
  }
  return req;
}

export async function reviseDraft(
  deps: ReviseDraftDeps,
  input: unknown,
): Promise<HandlerResult<ReviseDraftResult>> {
  const validated = validate(input);
  if (isHandlerError(validated)) {
    return { ok: false, error: validated };
  }
  const req = validated;

  const existing = await deps.repo.findById(req.draftId);
  if (existing === null) {
    return { ok: false, error: { code: 'NOT_FOUND', message: `draft ${req.draftId} not found` } };
  }
  if (existing.revision !== req.expectedRevision) {
    return {
      ok: false,
      error: {
        code: 'REVISION_CONFLICT',
        message: `expected revision ${req.expectedRevision} but current is ${existing.revision}`,
      },
    };
  }

  const now = deps.now ?? (() => new Date());
  const updatedAt = now().toISOString();
  const next: DraftRecord = {
    draftId: existing.draftId,
    revision: existing.revision + 1,
    title: req.title !== undefined ? req.title : existing.title,
    content: req.content !== undefined ? req.content : existing.content,
    summary: req.summary !== undefined ? req.summary : existing.summary,
    editorId: req.editorId,
    updatedAt,
  };

  const saved = await deps.repo.save(next);
  const result: ReviseDraftResult = {
    draftId: saved.draftId,
    revision: saved.revision,
    title: saved.title,
    content: saved.content,
    summary: saved.summary,
    editorId: saved.editorId,
    updatedAt: saved.updatedAt,
  };
  return { ok: true, data: result };
}

export function createInMemoryDraftRepo(seed: DraftRecord[] = []): DraftRepo {
  const store = new Map<string, DraftRecord>();
  for (const record of seed) {
    store.set(record.draftId, { ...record });
  }
  return {
    async findById(draftId: string): Promise<DraftRecord | null> {
      const found = store.get(draftId);
      return found === undefined ? null : { ...found };
    },
    async save(record: DraftRecord): Promise<DraftRecord> {
      store.set(record.draftId, { ...record });
      return { ...record };
    },
  };
}

export function createReviseDraftDeps(repo: DraftRepo): ReviseDraftDeps {
  return { repo, newId: randomUUID };
}
