import { createHash } from 'node:crypto';

/**
 * rule.qualityExemptionScope.reviseNativeDraft
 *
 * 修订（revise）一条已存在的质量豁免范围原生草稿（native draft）。
 * 上游 createDraft 产出草稿并返回 receiptId / idempotencyKey / resultKind。
 * 本接口基于草稿 id 做修订，要求：
 *  - 入参严格校验（错误码 INVALID_ARGUMENT）
 *  - 草稿必须存在（NOT_FOUND）
 *  - 乐观并发：expectedRevision 必须与当前 revision 一致（CONFLICT）
 *  - 幂等：同一 idempotencyKey + 相同 payload 重复提交返回首次结果（IDEMPOTENT_REPLAY）
 */

export type ResultKind = 'REVISED' | 'IDEMPOTENT_REPLAY';

export interface ReviseNativeDraftRequest {
  draftId: string;
  expectedRevision: number;
  idempotencyKey: string;
  patch: {
    scopeCode?: string;
    scopeName?: string;
    exemptionReason?: string;
    enabled?: boolean;
  };
  operatorId: string;
}

export interface ReviseNativeDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface NativeDraftRecord {
  draftId: string;
  revision: number;
  scopeCode: string;
  scopeName: string;
  exemptionReason: string;
  enabled: boolean;
  updatedAt: string;
}

export interface DraftRepo {
  get(draftId: string): Promise<NativeDraftRecord | undefined>;
  save(record: NativeDraftRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<{ fingerprint: string; response: ReviseNativeDraftResponse } | undefined>;
  put(key: string, entry: { fingerprint: string; response: ReviseNativeDraftResponse }): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  idempotencyStore: IdempotencyStore;
  clock: Clock;
  idGenerator: () => string;
}

const DRAFT_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const SCOPE_CODE_RE = /^[A-Za-z0-9_.-]{2,64}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

function validateRequest(raw: unknown): HandlerResult<ReviseNativeDraftRequest> {
  if (!isPlainObject(raw)) {
    return invalid('request must be an object');
  }
  const { draftId, expectedRevision, idempotencyKey, patch, operatorId } = raw;

  if (typeof draftId !== 'string' || !DRAFT_ID_RE.test(draftId)) {
    return invalid('draftId is invalid', { field: 'draftId' });
  }
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return invalid('expectedRevision must be a non-negative integer', { field: 'expectedRevision' });
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return invalid('idempotencyKey is invalid', { field: 'idempotencyKey' });
  }
  if (typeof operatorId !== 'string' || operatorId.trim().length === 0 || operatorId.length > 128) {
    return invalid('operatorId is invalid', { field: 'operatorId' });
  }
  if (!isPlainObject(patch)) {
    return invalid('patch must be an object', { field: 'patch' });
  }

  const normalizedPatch: ReviseNativeDraftRequest['patch'] = {};
  if (patch.scopeCode !== undefined) {
    if (typeof patch.scopeCode !== 'string' || !SCOPE_CODE_RE.test(patch.scopeCode)) {
      return invalid('patch.scopeCode is invalid', { field: 'patch.scopeCode' });
    }
    normalizedPatch.scopeCode = patch.scopeCode;
  }
  if (patch.scopeName !== undefined) {
    if (typeof patch.scopeName !== 'string' || patch.scopeName.trim().length === 0 || patch.scopeName.length > 128) {
      return invalid('patch.scopeName is invalid', { field: 'patch.scopeName' });
    }
    normalizedPatch.scopeName = patch.scopeName.trim();
  }
  if (patch.exemptionReason !== undefined) {
    if (
      typeof patch.exemptionReason !== 'string' ||
      patch.exemptionReason.trim().length === 0 ||
      patch.exemptionReason.length > 512
    ) {
      return invalid('patch.exemptionReason is invalid', { field: 'patch.exemptionReason' });
    }
    normalizedPatch.exemptionReason = patch.exemptionReason.trim();
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      return invalid('patch.enabled must be boolean', { field: 'patch.enabled' });
    }
    normalizedPatch.enabled = patch.enabled;
  }

  if (Object.keys(normalizedPatch).length === 0) {
    return invalid('patch must contain at least one field', { field: 'patch' });
  }

  return {
    ok: true,
    value: {
      draftId,
      expectedRevision,
      idempotencyKey,
      patch: normalizedPatch,
      operatorId,
    },
  };
}

function fingerprintOf(req: ReviseNativeDraftRequest): string {
  const canonical = JSON.stringify({
    draftId: req.draftId,
    expectedRevision: req.expectedRevision,
    operatorId: req.operatorId,
    patch: {
      scopeCode: req.patch.scopeCode ?? null,
      scopeName: req.patch.scopeName ?? null,
      exemptionReason: req.patch.exemptionReason ?? null,
      enabled: req.patch.enabled ?? null,
    },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function createReviseNativeDraftHandler(
  deps: HandlerDeps,
): (raw: unknown) => Promise<HandlerResult<ReviseNativeDraftResponse>> {
  return async (raw: unknown): Promise<HandlerResult<ReviseNativeDraftResponse>> => {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;
    const fingerprint = fingerprintOf(req);

    try {
      const existing = await deps.idempotencyStore.get(req.idempotencyKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'idempotencyKey reused with different payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return {
          ok: true,
          value: { ...existing.response, resultKind: 'IDEMPOTENT_REPLAY' },
        };
      }

      const draft = await deps.draftRepo.get(req.draftId);
      if (!draft) {
        return {
          ok: false,
          error: { code: 'NOT_FOUND', message: 'native draft not found', details: { draftId: req.draftId } },
        };
      }

      if (draft.revision !== req.expectedRevision) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'revision mismatch',
            details: { expectedRevision: req.expectedRevision, actualRevision: draft.revision },
          },
        };
      }

      const now = deps.clock.now();
      const updated: NativeDraftRecord = {
        ...draft,
        scopeCode: req.patch.scopeCode ?? draft.scopeCode,
        scopeName: req.patch.scopeName ?? draft.scopeName,
        exemptionReason: req.patch.exemptionReason ?? draft.exemptionReason,
        enabled: req.patch.enabled ?? draft.enabled,
        revision: draft.revision + 1,
        updatedAt: now.toISOString(),
      };

      await deps.draftRepo.save(updated);

      const response: ReviseNativeDraftResponse = {
        receiptId: deps.idGenerator(),
        idempotencyKey: req.idempotencyKey,
        resultKind: 'REVISED',
        draftId: updated.draftId,
        revision: updated.revision,
        updatedAt: updated.updatedAt,
      };

      await deps.idempotencyStore.put(req.idempotencyKey, { fingerprint, response });

      return { ok: true, value: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL', message } };
    }
  };
}
