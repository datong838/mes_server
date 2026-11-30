import { randomUUID } from 'node:crypto';

export type RevokeExemptionBasisRequest = {
  exemptionBasisId: string;
  reason: string;
  idempotencyKey?: string;
  operatorId?: string;
};

export type RevokeExemptionBasisResponse = {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revoked' | 'already_revoked';
  exemptionBasisId: string;
  revokedAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } };

export type ExemptionBasisRecord = {
  id: string;
  status: 'draft' | 'active' | 'revoked';
  revokedAt: string | null;
  revokeReason: string | null;
};

export interface ExemptionBasisRepo {
  findById(id: string): Promise<ExemptionBasisRecord | null>;
  markRevoked(
    id: string,
    reason: string,
    revokedAt: string,
    operatorId: string | null,
  ): Promise<ExemptionBasisRecord>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(
    key: string,
  ): Promise<RevokeExemptionBasisResponse | null>;
  save(key: string, receipt: RevokeExemptionBasisResponse): Promise<void>;
}

export type RevokeDeps = {
  exemptionBasisRepo: ExemptionBasisRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
  newId?: () => string;
};

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_REASON_LENGTH = 500;

export function validateRevokeRequest(
  raw: unknown,
): HandlerResult<RevokeExemptionBasisRequest> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const body = raw as Record<string, unknown>;

  const exemptionBasisId = body['exemptionBasisId'];
  if (typeof exemptionBasisId !== 'string' || !ID_PATTERN.test(exemptionBasisId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'exemptionBasisId must be a non-empty id string (<=64 chars)',
      },
    };
  }

  const reason = body['reason'];
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason must be a non-empty string' },
    };
  }
  if (reason.length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `reason must be at most ${MAX_REASON_LENGTH} characters`,
      },
    };
  }

  const idempotencyKey = body['idempotencyKey'];
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string when provided',
      },
    };
  }

  const operatorId = body['operatorId'];
  if (operatorId !== undefined && typeof operatorId !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId must be a string when provided' },
    };
  }

  return {
    ok: true,
    data: {
      exemptionBasisId,
      reason: reason.trim(),
      ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}),
      ...(typeof operatorId === 'string' ? { operatorId } : {}),
    },
  };
}

export async function revokeExemptionBasis(
  req: RevokeExemptionBasisRequest,
  deps: RevokeDeps,
): Promise<HandlerResult<RevokeExemptionBasisResponse>> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const idempotencyKey = req.idempotencyKey ?? newId();

  const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
  if (existingReceipt) {
    return { ok: true, data: existingReceipt };
  }

  const record = await deps.exemptionBasisRepo.findById(req.exemptionBasisId);
  if (!record) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `exemption basis ${req.exemptionBasisId} not found`,
      },
    };
  }

  if (record.status === 'revoked') {
    const receipt: RevokeExemptionBasisResponse = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: 'already_revoked',
      exemptionBasisId: record.id,
      revokedAt: record.revokedAt ?? now().toISOString(),
    };
    await deps.receiptRepo.save(idempotencyKey, receipt);
    return { ok: true, data: receipt };
  }

  if (record.status !== 'active') {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: `exemption basis ${record.id} in status ${record.status} cannot be revoked`,
      },
    };
  }

  const revokedAt = now().toISOString();
  const updated = await deps.exemptionBasisRepo.markRevoked(
    record.id,
    req.reason,
    revokedAt,
    req.operatorId ?? null,
  );

  const receipt: RevokeExemptionBasisResponse = {
    receiptId: newId(),
    idempotencyKey,
    resultKind: 'revoked',
    exemptionBasisId: updated.id,
    revokedAt: updated.revokedAt ?? revokedAt,
  };
  await deps.receiptRepo.save(idempotencyKey, receipt);
  return { ok: true, data: receipt };
}

export function createRevokeHandler(deps: RevokeDeps) {
  return async function handler(raw: unknown): Promise<HandlerResult<RevokeExemptionBasisResponse>> {
    const validated = validateRevokeRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await revokeExemptionBasis(validated.data, deps);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export type RevokeHandler = ReturnType<typeof createRevokeHandler>;
