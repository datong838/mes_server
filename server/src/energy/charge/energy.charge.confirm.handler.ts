import { randomUUID } from 'node:crypto';

/**
 * energy.charge.confirm
 * 模块: M-energy / 域: energy
 *
 * 充电订单确认（幂等）：把一笔处于 PENDING 的充电会话确认为已结算，
 * 写入确认记录并返回结算摘要。重复提交同一 idempotencyKey 返回首次结果。
 */

export type ChargeConfirmStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED';

export interface ChargeSessionRecord {
  sessionId: string;
  tenantId: string;
  userId: string;
  stationId: string;
  connectorId: string;
  energyKwh: number;
  unitPrice: number;
  amount: number;
  status: ChargeConfirmStatus;
  startedAt: string;
  endedAt: string | null;
  confirmedAt: string | null;
}

export interface ChargeConfirmRequest {
  tenantId: string;
  sessionId: string;
  idempotencyKey: string;
  operatorId: string;
  remark?: string;
}

export interface ChargeConfirmResponse {
  sessionId: string;
  tenantId: string;
  status: ChargeConfirmStatus;
  energyKwh: number;
  unitPrice: number;
  amount: number;
  confirmedAt: string;
  idempotencyKey: string;
  replayed: boolean;
}

export type EnergyErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_STATE_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface EnergyError {
  code: EnergyErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type EnergyResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: EnergyError };

export function isEnergyError<T>(value: T | EnergyError): value is EnergyError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    'message' in value &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface ChargeSessionRepo {
  findById(tenantId: string, sessionId: string): Promise<ChargeSessionRecord | null>;
  markConfirmed(
    tenantId: string,
    sessionId: string,
    confirmedAt: string,
  ): Promise<ChargeSessionRecord | null>;
}

export interface ChargeConfirmRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ChargeConfirmResponse | null>;
  save(
    tenantId: string,
    idempotencyKey: string,
    response: ChargeConfirmResponse,
  ): Promise<void>;
}

export interface ConfirmDeps {
  sessionRepo: ChargeSessionRepo;
  confirmRepo: ChargeConfirmRepo;
  now?: () => Date;
  newId?: () => string;
}

/* ------------------------------------------------------------------ */
/* 输入校验                                                            */
/* ------------------------------------------------------------------ */

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): EnergyResult<ChargeConfirmRequest> {
  if (input === null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }

  const raw = input as Record<string, unknown>;

  const tenantId = raw['tenantId'];
  if (!isNonEmptyString(tenantId) || !ID_PATTERN.test(tenantId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'tenantId is required and must match [A-Za-z0-9_.:-]{1,64}',
        details: { field: 'tenantId' },
      },
    };
  }

  const sessionId = raw['sessionId'];
  if (!isNonEmptyString(sessionId) || !ID_PATTERN.test(sessionId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'sessionId is required and must match [A-Za-z0-9_.:-]{1,64}',
        details: { field: 'sessionId' },
      },
    };
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey) || idempotencyKey.length > 128) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required and must be at most 128 chars',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  const operatorId = raw['operatorId'];
  if (!isNonEmptyString(operatorId) || !ID_PATTERN.test(operatorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required and must match [A-Za-z0-9_.:-]{1,64}',
        details: { field: 'operatorId' },
      },
    };
  }

  const remarkRaw = raw['remark'];
  if (remarkRaw !== undefined && remarkRaw !== null && typeof remarkRaw !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'remark must be a string when provided',
        details: { field: 'remark' },
      },
    };
  }

  const request: ChargeConfirmRequest = {
    tenantId,
    sessionId,
    idempotencyKey,
    operatorId,
  };
  if (typeof remarkRaw === 'string') {
    request.remark = remarkRaw;
  }

  return { ok: true, data: request };
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toResponse(
  session: ChargeSessionRecord,
  idempotencyKey: string,
  confirmedAt: string,
  replayed: boolean,
): ChargeConfirmResponse {
  return {
    sessionId: session.sessionId,
    tenantId: session.tenantId,
    status: session.status,
    energyKwh: round2(session.energyKwh),
    unitPrice: round2(session.unitPrice),
    amount: round2(session.amount),
    confirmedAt,
    idempotencyKey,
    replayed,
  };
}

export async function confirmCharge(
  deps: ConfirmDeps,
  input: unknown,
): Promise<EnergyResult<ChargeConfirmResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    // 幂等：先查已确认记录
    const existing = await deps.confirmRepo.findByIdempotencyKey(
      req.tenantId,
      req.idempotencyKey,
    );
    if (existing !== null) {
      if (existing.sessionId !== req.sessionId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different session',
            details: {
              idempotencyKey: req.idempotencyKey,
              existingSessionId: existing.sessionId,
              requestSessionId: req.sessionId,
            },
          },
        };
      }
      return { ok: true, data: { ...existing, replayed: true } };
    }

    const session = await deps.sessionRepo.findById(req.tenantId, req.sessionId);
    if (session === null) {
      return {
        ok: false,
        error: {
          code: 'SESSION_NOT_FOUND',
          message: 'charge session not found',
          details: { sessionId: req.sessionId, tenantId: req.tenantId },
        },
      };
    }

    if (session.status === 'CANCELLED') {
      return {
        ok: false,
        error: {
          code: 'SESSION_STATE_CONFLICT',
          message: 'charge session is cancelled and cannot be confirmed',
          details: { sessionId: req.sessionId, status: session.status },
        },
      };
    }

    if (session.status === 'CONFIRMED') {
      const confirmedAt = session.confirmedAt ?? now().toISOString();
      const response = toResponse(session, req.idempotencyKey, confirmedAt, true);
      await deps.confirmRepo.save(req.tenantId, req.idempotencyKey, response);
      return { ok: true, data: response };
    }

    const confirmedAt = now().toISOString();
    const updated = await deps.sessionRepo.markConfirmed(
      req.tenantId,
      req.sessionId,
      confirmedAt,
    );
    if (updated === null) {
      return {
        ok: false,
        error: {
          code: 'SESSION_STATE_CONFLICT',
          message: 'charge session could not be confirmed (concurrent update)',
          details: { sessionId: req.sessionId },
        },
      };
    }

    const response = toResponse(updated, req.idempotencyKey, confirmedAt, false);
    await deps.confirmRepo.save(req.tenantId, req.idempotencyKey, response);

    // newId 保留用于审计链路（确认流水号），确保依赖注入可用
    void newId();

    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handler(
  deps: ConfirmDeps,
  input: unknown,
  _ctx: HandlerContext = {},
): Promise<HandlerResult> {
  const result = await confirmCharge(deps, input);
  if (result.ok) {
    return { status: 200, body: { ok: true, data: result.data } };
  }

  const statusByCode: Record<EnergyErrorCode, number> = {
    INVALID_ARGUMENT: 400,
    SESSION_NOT_FOUND: 404,
    SESSION_STATE_CONFLICT: 409,
    IDEMPOTENCY_CONFLICT: 409,
    INTERNAL_ERROR: 500,
  };

  return {
    status: statusByCode[result.error.code],
    body: { ok: false, error: result.error },
  };
}

export default handler;
