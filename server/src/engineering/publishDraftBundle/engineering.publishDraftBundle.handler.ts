import { randomUUID } from 'node:crypto';

export type PublishDraftBundleStatus = 'draft' | 'published' | 'archived';

export interface PublishDraftBundleRequest {
  bundleId: string;
  draftVersion: number;
  publishedBy: string;
  note?: string;
}

export interface PublishDraftBundleResponse {
  bundleId: string;
  publishedVersion: number;
  status: PublishDraftBundleStatus;
  publishedAt: string;
  publishedBy: string;
  idempotent: boolean;
}

export type EngineeringErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BUNDLE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_PUBLISHED'
  | 'INTERNAL_ERROR';

export interface EngineeringError {
  code: EngineeringErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: EngineeringError };

export interface DraftBundleRecord {
  bundleId: string;
  draftVersion: number;
  publishedVersion: number | null;
  status: PublishDraftBundleStatus;
  publishedAt: string | null;
  publishedBy: string | null;
}

export interface DraftBundleRepo {
  findById(bundleId: string): Promise<DraftBundleRecord | null>;
  markPublished(
    bundleId: string,
    draftVersion: number,
    publishedBy: string,
    publishedAt: string,
  ): Promise<DraftBundleRecord>;
}

export interface PublishDraftBundleDeps {
  repo: DraftBundleRepo;
  now?: () => Date;
  newId?: () => string;
}

export function isEngineeringError<T>(v: T | EngineeringError): v is EngineeringError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function invalid(message: string, details?: Record<string, unknown>): EngineeringError {
  const err: EngineeringError = { code: 'INVALID_ARGUMENT', message };
  if (details !== undefined) err.details = details;
  return err;
}

export function validatePublishDraftBundleRequest(
  input: unknown,
): HandlerResult<PublishDraftBundleRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: invalid('request body must be an object') };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.bundleId)) {
    return { ok: false, error: invalid('bundleId is required and must be a non-empty string') };
  }
  if (!isPositiveInteger(raw.draftVersion)) {
    return { ok: false, error: invalid('draftVersion must be a positive integer') };
  }
  if (!isNonEmptyString(raw.publishedBy)) {
    return { ok: false, error: invalid('publishedBy is required and must be a non-empty string') };
  }
  if (raw.note !== undefined && typeof raw.note !== 'string') {
    return { ok: false, error: invalid('note must be a string when provided') };
  }
  const req: PublishDraftBundleRequest = {
    bundleId: raw.bundleId.trim(),
    draftVersion: raw.draftVersion,
    publishedBy: raw.publishedBy.trim(),
  };
  if (typeof raw.note === 'string') req.note = raw.note;
  return { ok: true, value: req };
}

export async function publishDraftBundleService(
  req: PublishDraftBundleRequest,
  deps: PublishDraftBundleDeps,
): Promise<HandlerResult<PublishDraftBundleResponse>> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  const record = await deps.repo.findById(req.bundleId);
  if (record === null) {
    return {
      ok: false,
      error: {
        code: 'BUNDLE_NOT_FOUND',
        message: `draft bundle ${req.bundleId} not found`,
        details: { bundleId: req.bundleId },
      },
    };
  }

  if (record.publishedVersion !== null && record.publishedVersion === req.draftVersion) {
    return {
      ok: true,
      value: {
        bundleId: record.bundleId,
        publishedVersion: record.publishedVersion,
        status: record.status,
        publishedAt: record.publishedAt ?? now().toISOString(),
        publishedBy: record.publishedBy ?? req.publishedBy,
        idempotent: true,
      },
    };
  }

  if (record.draftVersion !== req.draftVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: `draftVersion mismatch: expected ${record.draftVersion}, got ${req.draftVersion}`,
        details: { expected: record.draftVersion, actual: req.draftVersion },
      },
    };
  }

  if (record.status === 'archived') {
    return {
      ok: false,
      error: {
        code: 'ALREADY_PUBLISHED',
        message: `draft bundle ${req.bundleId} is archived and cannot be published`,
        details: { bundleId: req.bundleId, status: record.status },
      },
    };
  }

  const publishedAt = now().toISOString();
  const updated = await deps.repo.markPublished(
    req.bundleId,
    req.draftVersion,
    req.publishedBy,
    publishedAt,
  );

  const publishId = newId();
  const response: PublishDraftBundleResponse = {
    bundleId: updated.bundleId,
    publishedVersion: updated.publishedVersion ?? req.draftVersion,
    status: updated.status,
    publishedAt: updated.publishedAt ?? publishedAt,
    publishedBy: updated.publishedBy ?? req.publishedBy,
    idempotent: false,
  };
  void publishId;
  return { ok: true, value: response };
}

export async function publishDraftBundleHandler(
  input: unknown,
  deps: PublishDraftBundleDeps,
): Promise<HandlerResult<PublishDraftBundleResponse>> {
  const validated = validatePublishDraftBundleRequest(input);
  if (!validated.ok) return validated;
  try {
    return await publishDraftBundleService(validated.value, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export function createInMemoryDraftBundleRepo(
  seed: readonly DraftBundleRecord[] = [],
): DraftBundleRepo {
  const store = new Map<string, DraftBundleRecord>();
  for (const item of seed) store.set(item.bundleId, { ...item });
  return {
    async findById(bundleId: string): Promise<DraftBundleRecord | null> {
      const found = store.get(bundleId);
      return found === undefined ? null : { ...found };
    },
    async markPublished(
      bundleId: string,
      draftVersion: number,
      publishedBy: string,
      publishedAt: string,
    ): Promise<DraftBundleRecord> {
      const current = store.get(bundleId);
      if (current === undefined) {
        throw new Error(`draft bundle ${bundleId} not found`);
      }
      const next: DraftBundleRecord = {
        ...current,
        draftVersion,
        publishedVersion: draftVersion,
        status: 'published',
        publishedAt,
        publishedBy,
      };
      store.set(bundleId, next);
      return { ...next };
    },
  };
}
