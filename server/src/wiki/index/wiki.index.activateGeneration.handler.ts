import { randomUUID } from 'node:crypto';

export type WikiGenerationStatus = 'draft' | 'active' | 'archived';

export interface WikiGenerationRecord {
  generationId: string;
  wikiId: string;
  status: WikiGenerationStatus;
  activatedAt: string | null;
  updatedAt: string;
}

export interface ActivateGenerationRequest {
  wikiId: string;
  generationId: string;
  expectedStatus?: WikiGenerationStatus;
}

export interface ActivateGenerationResponse {
  generationId: string;
  wikiId: string;
  status: WikiGenerationStatus;
  activatedAt: string;
  previousActiveGenerationId: string | null;
  idempotent: boolean;
}

export type WikiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface WikiHandlerError {
  code: WikiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: WikiHandlerError };

export function isWikiHandlerError<T>(v: T | WikiHandlerError): v is WikiHandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

export interface WikiGenerationRepo {
  findById(wikiId: string, generationId: string): Promise<WikiGenerationRecord | null>;
  findActive(wikiId: string): Promise<WikiGenerationRecord | null>;
  activate(
    wikiId: string,
    generationId: string,
    activatedAt: string,
  ): Promise<WikiGenerationRecord>;
  archive(wikiId: string, generationId: string, updatedAt: string): Promise<void>;
}

export interface ActivateGenerationDeps {
  repo: WikiGenerationRepo;
  now?: () => Date;
  newId?: () => string;
}

const VALID_STATUSES: readonly WikiGenerationStatus[] = ['draft', 'active', 'archived'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isWikiGenerationStatus(v: unknown): v is WikiGenerationStatus {
  return typeof v === 'string' && (VALID_STATUSES as readonly string[]).includes(v);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateActivateGenerationRequest(
  raw: unknown,
): HandlerResult<ActivateGenerationRequest> {
  if (raw == null || typeof raw !== 'object') {
    return invalid('request body must be an object');
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body.wikiId)) {
    return invalid('wikiId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(body.generationId)) {
    return invalid('generationId is required and must be a non-empty string');
  }
  if (body.expectedStatus !== undefined && !isWikiGenerationStatus(body.expectedStatus)) {
    return invalid('expectedStatus must be one of draft|active|archived');
  }
  const req: ActivateGenerationRequest = {
    wikiId: body.wikiId,
    generationId: body.generationId,
  };
  if (body.expectedStatus !== undefined) {
    req.expectedStatus = body.expectedStatus;
  }
  return { ok: true, value: req };
}

export async function activateGenerationService(
  req: ActivateGenerationRequest,
  deps: ActivateGenerationDeps,
): Promise<HandlerResult<ActivateGenerationResponse>> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  void newId;

  const target = await deps.repo.findById(req.wikiId, req.generationId);
  if (target === null) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `generation ${req.generationId} not found in wiki ${req.wikiId}`,
      },
    };
  }

  if (req.expectedStatus !== undefined && target.status !== req.expectedStatus) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: `generation status is ${target.status}, expected ${req.expectedStatus}`,
        details: { actualStatus: target.status, expectedStatus: req.expectedStatus },
      },
    };
  }

  if (target.status === 'archived') {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'archived generation cannot be activated',
        details: { generationId: target.generationId },
      },
    };
  }

  const currentActive = await deps.repo.findActive(req.wikiId);
  const activatedAt = now().toISOString();

  if (currentActive !== null && currentActive.generationId === req.generationId) {
    return {
      ok: true,
      value: {
        generationId: target.generationId,
        wikiId: target.wikiId,
        status: 'active',
        activatedAt: currentActive.activatedAt ?? activatedAt,
        previousActiveGenerationId: null,
        idempotent: true,
      },
    };
  }

  if (currentActive !== null) {
    await deps.repo.archive(req.wikiId, currentActive.generationId, activatedAt);
  }

  const activated = await deps.repo.activate(req.wikiId, req.generationId, activatedAt);

  return {
    ok: true,
    value: {
      generationId: activated.generationId,
      wikiId: activated.wikiId,
      status: 'active',
      activatedAt: activated.activatedAt ?? activatedAt,
      previousActiveGenerationId: currentActive === null ? null : currentActive.generationId,
      idempotent: false,
    },
  };
}

export async function activateGenerationHandler(
  raw: unknown,
  deps: ActivateGenerationDeps,
): Promise<HandlerResult<ActivateGenerationResponse>> {
  const validated = validateActivateGenerationRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await activateGenerationService(validated.value, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createInMemoryGenerationRepo(
  seed: readonly WikiGenerationRecord[] = [],
): WikiGenerationRepo {
  const store = new Map<string, WikiGenerationRecord>();
  for (const rec of seed) {
    store.set(`${rec.wikiId}::${rec.generationId}`, { ...rec });
  }
  const key = (wikiId: string, generationId: string): string => `${wikiId}::${generationId}`;

  return {
    async findById(wikiId: string, generationId: string): Promise<WikiGenerationRecord | null> {
      const rec = store.get(key(wikiId, generationId));
      return rec === undefined ? null : { ...rec };
    },
    async findActive(wikiId: string): Promise<WikiGenerationRecord | null> {
      for (const rec of store.values()) {
        if (rec.wikiId === wikiId && rec.status === 'active') {
          return { ...rec };
        }
      }
      return null;
    },
    async activate(
      wikiId: string,
      generationId: string,
      activatedAt: string,
    ): Promise<WikiGenerationRecord> {
      const k = key(wikiId, generationId);
      const rec = store.get(k);
      if (rec === undefined) {
        throw new Error(`generation ${generationId} not found in wiki ${wikiId}`);
      }
      const next: WikiGenerationRecord = {
        ...rec,
        status: 'active',
        activatedAt,
        updatedAt: activatedAt,
      };
      store.set(k, next);
      return { ...next };
    },
    async archive(wikiId: string, generationId: string, updatedAt: string): Promise<void> {
      const k = key(wikiId, generationId);
      const rec = store.get(k);
      if (rec === undefined) {
        return;
      }
      store.set(k, { ...rec, status: 'archived', updatedAt });
    },
  };
}
