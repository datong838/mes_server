import { randomUUID } from 'node:crypto';

export type FormulaStatus = 'draft' | 'approved' | 'rejected';

export interface FormulaDraftRecord {
  id: string;
  formulaCode: string;
  version: number;
  status: FormulaStatus;
  content: string;
  approvedBy: string | null;
  approvedAt: string | null;
  updatedAt: string;
}

export interface ApproveDraftRequest {
  formulaId: string;
  approverId: string;
  comment?: string;
  idempotencyKey?: string;
}

export interface ApproveDraftResponse {
  formulaId: string;
  status: FormulaStatus;
  approvedBy: string;
  approvedAt: string;
  version: number;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface FormulaRepo {
  findById(id: string): Promise<FormulaDraftRecord | null>;
  updateStatus(
    id: string,
    patch: {
      status: FormulaStatus;
      approvedBy: string;
      approvedAt: string;
    },
  ): Promise<FormulaDraftRecord>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ApproveDraftResponse | null>;
  set(key: string, value: ApproveDraftResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: FormulaRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  if (v == null || typeof v !== 'object') {
    return false;
  }
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ApproveDraftRequest> {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.formulaId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'formulaId is required' },
    };
  }
  if (!isNonEmptyString(raw.approverId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'approverId is required' },
    };
  }
  if (raw.comment != null && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string' },
    };
  }
  if (raw.idempotencyKey != null && typeof raw.idempotencyKey !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a string' },
    };
  }
  const req: ApproveDraftRequest = {
    formulaId: raw.formulaId,
    approverId: raw.approverId,
  };
  if (typeof raw.comment === 'string') {
    req.comment = raw.comment;
  }
  if (typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim().length > 0) {
    req.idempotencyKey = raw.idempotencyKey;
  }
  return { ok: true, data: req };
}

export async function approveDraft(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<ApproveDraftResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    if (req.idempotencyKey != null) {
      const cached = await deps.idempotency.get(req.idempotencyKey);
      if (cached != null) {
        return { ok: true, data: cached };
      }
    }

    const record = await deps.repo.findById(req.formulaId);
    if (record == null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `formula draft not found: ${req.formulaId}`,
          details: { formulaId: req.formulaId },
        },
      };
    }

    if (record.status === 'approved') {
      const already: ApproveDraftResponse = {
        formulaId: record.id,
        status: record.status,
        approvedBy: record.approvedBy ?? req.approverId,
        approvedAt: record.approvedAt ?? now().toISOString(),
        version: record.version,
      };
      if (req.idempotencyKey != null) {
        await deps.idempotency.set(req.idempotencyKey, already);
      }
      return { ok: true, data: already };
    }

    if (record.status !== 'draft') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: `formula draft in status ${record.status} cannot be approved`,
          details: { formulaId: record.id, status: record.status },
        },
      };
    }

    const approvedAt = now().toISOString();
    const updated = await deps.repo.updateStatus(record.id, {
      status: 'approved',
      approvedBy: req.approverId,
      approvedAt,
    });

    const response: ApproveDraftResponse = {
      formulaId: updated.id,
      status: updated.status,
      approvedBy: updated.approvedBy ?? req.approverId,
      approvedAt: updated.approvedAt ?? approvedAt,
      version: updated.version,
    };

    if (req.idempotencyKey != null) {
      await deps.idempotency.set(req.idempotencyKey, response);
    }

    void newId;
    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL', message },
    };
  }
}

export const formulaApproveDraftHandler = {
  apiId: 'formula.approveDraft',
  handle: approveDraft,
};
