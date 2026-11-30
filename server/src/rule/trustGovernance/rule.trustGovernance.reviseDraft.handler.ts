import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    title?: string;
    content?: string;
    tags?: string[];
  };
  actorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; value: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  version: number;
  title: string;
  content: string;
  tags: string[];
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface TrustGovernanceStore {
  getDraft(draftId: string): DraftRecord | undefined;
  saveDraft(record: DraftRecord): void;
  getIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(record: IdempotencyRecord): void;
}

export class InMemoryTrustGovernanceStore implements TrustGovernanceStore {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  getDraft(draftId: string): DraftRecord | undefined {
    return this.drafts.get(draftId);
  }

  saveDraft(record: DraftRecord): void {
    this.drafts.set(record.draftId, record);
  }

  getIdempotency(key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(key);
  }

  saveIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(record.idempotencyKey, record);
  }
}

const MAX_TITLE_LEN = 200;
const MAX_CONTENT_LEN = 100_000;
const MAX_TAGS = 32;
const MAX_TAG_LEN = 64;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | { ok: false; error: HandlerError } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (!isNonEmptyString(raw.actorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'actorId is required' } };
  }
  if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' } };
  }
  if (typeof raw.patch !== 'object' || raw.patch === null || Array.isArray(raw.patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }

  const patchRaw = raw.patch as Record<string, unknown>;
  const patch: ReviseDraftRequest['patch'] = {};

  if (patchRaw.title !== undefined) {
    if (typeof patchRaw.title !== 'string' || patchRaw.title.trim().length === 0) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.title must be a non-empty string' } };
    }
    if (patchRaw.title.length > MAX_TITLE_LEN) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `patch.title exceeds ${MAX_TITLE_LEN} chars` } };
    }
    patch.title = patchRaw.title;
  }

  if (patchRaw.content !== undefined) {
    if (typeof patchRaw.content !== 'string') {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.content must be a string' } };
    }
    if (patchRaw.content.length > MAX_CONTENT_LEN) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `patch.content exceeds ${MAX_CONTENT_LEN} chars` } };
    }
    patch.content = patchRaw.content;
  }

  if (patchRaw.tags !== undefined) {
    if (!Array.isArray(patchRaw.tags)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.tags must be an array' } };
    }
    if (patchRaw.tags.length > MAX_TAGS) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `patch.tags exceeds ${MAX_TAGS} items` } };
    }
    const tags: string[] = [];
    for (const t of patchRaw.tags) {
      if (typeof t !== 'string' || t.trim().length === 0) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.tags items must be non-empty strings' } };
      }
      if (t.length > MAX_TAG_LEN) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `patch.tags item exceeds ${MAX_TAG_LEN} chars` } };
      }
      tags.push(t);
    }
    patch.tags = tags;
  }

  if (patch.title === undefined && patch.content === undefined && patch.tags === undefined) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' } };
  }

  return {
    ok: true,
    value: {
      draftId: raw.draftId,
      idempotencyKey: raw.idempotencyKey,
      expectedVersion: raw.expectedVersion,
      patch,
      actorId: raw.actorId,
    },
  };
}

function fingerprint(req: ReviseDraftRequest): string {
  return JSON.stringify({
    draftId: req.draftId,
    expectedVersion: req.expectedVersion,
    patch: req.patch,
    actorId: req.actorId,
  });
}

function applyPatch(draft: DraftRecord, patch: ReviseDraftRequest['patch']): { changed: boolean; next: DraftRecord } {
  let changed = false;
  const next: DraftRecord = { ...draft, tags: [...draft.tags] };

  if (patch.title !== undefined && patch.title !== draft.title) {
    next.title = patch.title;
    changed = true;
  }
  if (patch.content !== undefined && patch.content !== draft.content) {
    next.content = patch.content;
    changed = true;
  }
  if (patch.tags !== undefined) {
    const same = patch.tags.length === draft.tags.length && patch.tags.every((t, i) => t === draft.tags[i]);
    if (!same) {
      next.tags = [...patch.tags];
      changed = true;
    }
  }

  return { changed, next };
}

export function createReviseDraftHandler(store: TrustGovernanceStore) {
  return function handler(input: unknown): HandlerResult {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const req = validated.value;
    const fp = fingerprint(req);

    const existingIdem = store.getIdempotency(req.idempotencyKey);
    if (existingIdem) {
      if (existingIdem.requestFingerprint !== fp) {
        return {
          ok: false,
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'idempotencyKey reused with different payload' },
        };
      }
      return { ok: true, value: existingIdem.response };
    }

    const draft = store.getDraft(req.draftId);
    if (!draft) {
      return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` } };
    }

    if (draft.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `expected version ${req.expectedVersion} but current is ${draft.version}`,
        },
      };
    }

    const { changed, next } = applyPatch(draft, req.patch);
    const now = new Date().toISOString();

    let resultKind: ResultKind;
    let version: number;

    if (changed) {
      version = draft.version + 1;
      store.saveDraft({ ...next, version, updatedAt: now });
      resultKind = 'revised';
    } else {
      version = draft.version;
      resultKind = 'unchanged';
    }

    const response: ReviseDraftResponse = {
      receiptId: randomUUID(),
      idempotencyKey: req.idempotencyKey,
      resultKind,
      draftId: req.draftId,
      version,
      revisedAt: now,
    };

    store.saveIdempotency({ idempotencyKey: req.idempotencyKey, requestFingerprint: fp, response });

    return { ok: true, value: response };
  };
}

export const defaultStore = new InMemoryTrustGovernanceStore();

export const handler = createReviseDraftHandler(defaultStore);
