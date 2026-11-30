import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  expectedRevision: number;
  patch: {
    reason?: string;
    effectiveAt?: string;
    scope?: string[];
  };
  idempotencyKey: string;
  actor: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  draftId: string;
  revision: number;
  reason: string;
  effectiveAt: string;
  scope: string[];
  updatedAt: string;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReviseDraftRepo {
  getDraft(draftId: string): Promise<DraftRecord | undefined>;
  saveDraft(record: DraftRecord): Promise<void>;
  getIdempotency(key: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(key: string, record: IdempotencyRecord): Promise<void>;
}

export class InMemoryReviseDraftRepo implements ReviseDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed?: DraftRecord[]) {
    if (seed) {
      for (const d of seed) {
        this.drafts.set(d.draftId, { ...d, scope: [...d.scope] });
      }
    }
  }

  async getDraft(draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(draftId);
    return found ? { ...found, scope: [...found.scope] } : undefined;
  }

  async saveDraft(record: DraftRecord): Promise<void> {
    this.drafts.set(record.draftId, { ...record, scope: [...record.scope] });
  }

  async getIdempotency(key: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotency.get(key);
  }

  async saveIdempotency(key: string, record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(key, record);
  }
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(req: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r['draftId'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (typeof r['expectedRevision'] !== 'number' || !Number.isInteger(r['expectedRevision']) || r['expectedRevision'] < 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer' };
  }
  if (!isNonEmptyString(r['idempotencyKey'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(r['actor'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'actor is required' };
  }
  const patchRaw = r['patch'];
  if (typeof patchRaw !== 'object' || patchRaw === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  const p = patchRaw as Record<string, unknown>;
  const patch: ReviseDraftRequest['patch'] = {};
  if (p['reason'] !== undefined) {
    if (!isNonEmptyString(p['reason'])) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.reason must be a non-empty string' };
    }
    patch.reason = p['reason'];
  }
  if (p['effectiveAt'] !== undefined) {
    if (typeof p['effectiveAt'] !== 'string' || !ISO_RE.test(p['effectiveAt'])) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.effectiveAt must be an ISO-8601 UTC timestamp' };
    }
    patch.effectiveAt = p['effectiveAt'];
  }
  if (p['scope'] !== undefined) {
    if (!Array.isArray(p['scope']) || p['scope'].length === 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.scope must be a non-empty array' };
    }
    const scope: string[] = [];
    for (const item of p['scope']) {
      if (!isNonEmptyString(item)) {
        return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.scope items must be non-empty strings' };
      }
      scope.push(item);
    }
    patch.scope = scope;
  }
  if (patch.reason === undefined && patch.effectiveAt === undefined && patch.scope === undefined) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }
  return {
    ok: true,
    value: {
      draftId: r['draftId'],
      expectedRevision: r['expectedRevision'],
      patch,
      idempotencyKey: r['idempotencyKey'],
      actor: r['actor'],
    },
  };
}

function fingerprintOf(req: ReviseDraftRequest): string {
  return JSON.stringify({
    draftId: req.draftId,
    expectedRevision: req.expectedRevision,
    patch: {
      reason: req.patch.reason ?? null,
      effectiveAt: req.patch.effectiveAt ?? null,
      scope: req.patch.scope ?? null,
    },
    actor: req.actor,
  });
}

export interface HandlerDeps {
  repo: ReviseDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validate(req);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    const input = (validated as { ok: true; value: ReviseDraftRequest }).value;
    const fp = fingerprintOf(input);

    const existing = await deps.repo.getIdempotency(input.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fp) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with different payload',
        };
      }
      return { ok: true, data: existing.response };
    }

    const draft = await deps.repo.getDraft(input.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${input.draftId} not found` };
    }
    if (draft.revision !== input.expectedRevision) {
      return {
        ok: false,
        code: 'REVISION_CONFLICT',
        message: `expected revision ${input.expectedRevision} but current is ${draft.revision}`,
      };
    }

    const nextReason = input.patch.reason ?? draft.reason;
    const nextEffectiveAt = input.patch.effectiveAt ?? draft.effectiveAt;
    const nextScope = input.patch.scope ?? draft.scope;
    const unchanged =
      nextReason === draft.reason &&
      nextEffectiveAt === draft.effectiveAt &&
      nextScope.length === draft.scope.length &&
      nextScope.every((v, i) => v === draft.scope[i]);

    const timestamp = now().toISOString();
    const nextRevision = unchanged ? draft.revision : draft.revision + 1;

    if (!unchanged) {
      await deps.repo.saveDraft({
        draftId: draft.draftId,
        revision: nextRevision,
        reason: nextReason,
        effectiveAt: nextEffectiveAt,
        scope: [...nextScope],
        updatedAt: timestamp,
      });
    }

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      draftId: draft.draftId,
      revision: nextRevision,
      revisedAt: timestamp,
    };

    await deps.repo.saveIdempotency(input.idempotencyKey, { fingerprint: fp, response });
    return { ok: true, data: response };
  };
}

export const reviseDraftHandler = createReviseDraftHandler({
  repo: new InMemoryReviseDraftRepo(),
});
