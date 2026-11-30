/**
 * rule.sharedAllocation.reviseDraft handler
 *
 * Revises an existing shared-allocation draft. Supports idempotent replay via
 * an idempotency key, optimistic concurrency via draft revision, and returns a
 * discriminated result kind ('draft' | 'revised' | 'unchanged').
 */

export type ResultKind = 'draft' | 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  /** Idempotency key supplied by the caller; replays return the stored response. */
  idempotencyKey: string;
  /** Identifier of the draft to revise. */
  draftId: string;
  /** Expected current revision of the draft (optimistic concurrency). */
  expectedRevision: number;
  /** New allocation payload (partial patch semantics). */
  allocation: Record<string, unknown>;
  /** Optional free-form note attached to the revision. */
  note?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  resultKind: ResultKind;
  revision: number;
  allocation: Record<string, unknown>;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  revision: number;
  allocation: Record<string, unknown>;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
  createdAt: string;
}

export interface DraftRepo {
  get(draftId: string): Promise<DraftRecord | null>;
  /** Persists the draft only if the stored revision still equals expectedRevision. */
  updateIfRevision(
    draftId: string,
    expectedRevision: number,
    next: DraftRecord,
  ): Promise<boolean>;
}

export interface IdempotencyRepo {
  get(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  put(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  drafts: DraftRepo;
  idempotency: IdempotencyRepo;
  clock: Clock;
  /** Generates unique receipt identifiers. */
  newReceiptId(): string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    '{' +
    keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') +
    '}'
  );
}

function fingerprint(req: ReviseDraftRequest): string {
  return stableStringify({
    draftId: req.draftId,
    expectedRevision: req.expectedRevision,
    allocation: req.allocation,
    note: req.note ?? null,
  });
}

function validateRequest(req: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(req)) {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'request must be an object' },
    };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_REQUEST',
        message: 'idempotencyKey must be a non-empty string',
      },
    };
  }
  if (!isNonEmptyString(r.draftId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_REQUEST',
        message: 'draftId must be a non-empty string',
      },
    };
  }
  if (
    typeof r.expectedRevision !== 'number' ||
    !Number.isInteger(r.expectedRevision) ||
    r.expectedRevision < 0
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_REQUEST',
        message: 'expectedRevision must be a non-negative integer',
      },
    };
  }
  if (!isPlainObject(r.allocation)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_REQUEST',
        message: 'allocation must be a plain object',
      },
    };
  }
  if (r.note !== undefined && typeof r.note !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'note must be a string' },
    };
  }
  return {
    ok: true,
    value: {
      idempotencyKey: r.idempotencyKey,
      draftId: r.draftId,
      expectedRevision: r.expectedRevision,
      allocation: r.allocation,
      ...(r.note !== undefined ? { note: r.note as string } : {}),
    },
  };
}

function allocationsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function reviseDraftHandler(
    rawReq: unknown,
  ): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateRequest(rawReq);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;
    const fp = fingerprint(req);

    try {
      // 1. Idempotency replay check.
      const existing = await deps.idempotency.get(req.idempotencyKey);
      if (existing) {
        if (existing.requestFingerprint !== fp) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message:
                'idempotencyKey was reused with a different request payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, value: existing.response };
      }

      // 2. Load the draft.
      const draft = await deps.drafts.get(req.draftId);
      if (!draft) {
        return {
          ok: false,
          error: {
            code: 'DRAFT_NOT_FOUND',
            message: 'draft not found',
            details: { draftId: req.draftId },
          },
        };
      }

      // 3. Optimistic concurrency check.
      if (draft.revision !== req.expectedRevision) {
        return {
          ok: false,
          error: {
            code: 'REVISION_CONFLICT',
            message: 'draft revision does not match expectedRevision',
            details: {
              draftId: req.draftId,
              expectedRevision: req.expectedRevision,
              actualRevision: draft.revision,
            },
          },
        };
      }

      const now = deps.clock.now();
      const nowIso = now.toISOString();

      // 4. No-op detection: identical allocation => unchanged.
      if (allocationsEqual(draft.allocation, req.allocation)) {
        const response: ReviseDraftResponse = {
          receiptId: deps.newReceiptId(),
          idempotencyKey: req.idempotencyKey,
          draftId: draft.draftId,
          resultKind: 'unchanged',
          revision: draft.revision,
          allocation: draft.allocation,
          revisedAt: nowIso,
        };
        await deps.idempotency.put({
          idempotencyKey: req.idempotencyKey,
          requestFingerprint: fp,
          response,
          createdAt: nowIso,
        });
        return { ok: true, value: response };
      }

      // 5. Apply revision.
      const nextRevision = draft.revision + 1;
      const nextDraft: DraftRecord = {
        draftId: draft.draftId,
        revision: nextRevision,
        allocation: req.allocation,
        updatedAt: nowIso,
      };

      const updated = await deps.drafts.updateIfRevision(
        draft.draftId,
        req.expectedRevision,
        nextDraft,
      );
      if (!updated) {
        return {
          ok: false,
          error: {
            code: 'REVISION_CONFLICT',
            message: 'draft was modified concurrently',
            details: {
              draftId: req.draftId,
              expectedRevision: req.expectedRevision,
            },
          },
        };
      }

      const response: ReviseDraftResponse = {
        receiptId: deps.newReceiptId(),
        idempotencyKey: req.idempotencyKey,
        draftId: nextDraft.draftId,
        resultKind: 'revised',
        revision: nextDraft.revision,
        allocation: nextDraft.allocation,
        revisedAt: nowIso,
      };

      await deps.idempotency.put({
        idempotencyKey: req.idempotencyKey,
        requestFingerprint: fp,
        response,
        createdAt: nowIso,
      });

      return { ok: true, value: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();
  let receiptSeq = 0;

  const draftRepo: DraftRepo = {
    async get(draftId: string): Promise<DraftRecord | null> {
      const found = drafts.get(draftId);
      return found ? { ...found, allocation: { ...found.allocation } } : null;
    },
    async updateIfRevision(
      draftId: string,
      expectedRevision: number,
      next: DraftRecord,
    ): Promise<boolean> {
      const current = drafts.get(draftId);
      if (!current || current.revision !== expectedRevision) {
        return false;
      }
      drafts.set(draftId, {
        ...next,
        allocation: { ...next.allocation },
      });
      return true;
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(idempotencyKey: string): Promise<IdempotencyRecord | null> {
      const found = idempotency.get(idempotencyKey);
      return found
        ? {
            ...found,
            response: {
              ...found.response,
              allocation: { ...found.response.allocation },
            },
          }
        : null;
    },
    async put(record: IdempotencyRecord): Promise<void> {
      idempotency.set(record.idempotencyKey, {
        ...record,
        response: {
          ...record.response,
          allocation: { ...record.response.allocation },
        },
      });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  return {
    drafts: draftRepo,
    idempotency: idempotencyRepo,
    clock,
    newReceiptId(): string {
      receiptSeq += 1;
      return `rcpt_${Date.now().toString(36)}_${receiptSeq.toString(36)}`;
    },
  };
}

export default createReviseDraftHandler;
