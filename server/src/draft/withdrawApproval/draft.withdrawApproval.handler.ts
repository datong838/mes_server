import { randomUUID } from 'node:crypto';

export type DraftStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'withdrawn';

export interface DraftRecord {
  draftId: string;
  tenantId: string;
  status: DraftStatus;
  version: number;
  updatedAt: string;
}

export interface WithdrawApprovalRequest {
  draftId: string;
  tenantId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface WithdrawApprovalResponse {
  draftId: string;
  status: DraftStatus;
  version: number;
  withdrawnAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.details = details;
  }
}

export interface DraftRepo {
  findById(tenantId: string, draftId: string): Promise<DraftRecord | null>;
  updateStatus(
    tenantId: string,
    draftId: string,
    expectedVersion: number,
    nextStatus: DraftStatus,
  ): Promise<DraftRecord | null>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<WithdrawApprovalResponse | null>;
  put(tenantId: string, key: string, value: WithdrawApprovalResponse): Promise<void>;
}

export interface AuditRepo {
  append(entry: {
    auditId: string;
    tenantId: string;
    draftId: string;
    operatorId: string;
    action: 'draft.withdrawApproval';
    reason: string | null;
    at: string;
  }): Promise<void>;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  auditRepo: AuditRepo;
  now: () => Date;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_REASON_LENGTH = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): WithdrawApprovalRequest {
  if (typeof input !== 'object' || input === null) {
    throw new ApiError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId) || !ID_PATTERN.test(raw.draftId)) {
    throw new ApiError('INVALID_ARGUMENT', 'draftId is invalid', { field: 'draftId' });
  }
  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    throw new ApiError('INVALID_ARGUMENT', 'tenantId is invalid', { field: 'tenantId' });
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    throw new ApiError('INVALID_ARGUMENT', 'operatorId is invalid', { field: 'operatorId' });
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
    throw new ApiError('INVALID_ARGUMENT', 'idempotencyKey is invalid', { field: 'idempotencyKey' });
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      throw new ApiError('INVALID_ARGUMENT', 'reason must be a string', { field: 'reason' });
    }
    if (raw.reason.length > MAX_REASON_LENGTH) {
      throw new ApiError('INVALID_ARGUMENT', 'reason is too long', { field: 'reason' });
    }
  }

  return {
    draftId: raw.draftId,
    tenantId: raw.tenantId,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
    reason: typeof raw.reason === 'string' ? raw.reason : undefined,
  };
}

async function withdrawApprovalService(
  req: WithdrawApprovalRequest,
  deps: HandlerDeps,
): Promise<WithdrawApprovalResponse> {
  const replay = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (replay) {
    if (replay.draftId !== req.draftId) {
      throw new ApiError('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused for another draft', {
        idempotencyKey: req.idempotencyKey,
      });
    }
    return { ...replay, idempotentReplay: true };
  }

  const draft = await deps.draftRepo.findById(req.tenantId, req.draftId);
  if (!draft) {
    throw new ApiError('DRAFT_NOT_FOUND', 'draft not found', { draftId: req.draftId });
  }
  if (draft.status !== 'pending_approval') {
    throw new ApiError('INVALID_STATE_TRANSITION', 'draft is not pending approval', {
      draftId: draft.draftId,
      status: draft.status,
    });
  }

  const updated = await deps.draftRepo.updateStatus(
    req.tenantId,
    req.draftId,
    draft.version,
    'withdrawn',
  );
  if (!updated) {
    throw new ApiError('INVALID_STATE_TRANSITION', 'concurrent modification detected', {
      draftId: req.draftId,
    });
  }

  const withdrawnAt = deps.now().toISOString();
  const response: WithdrawApprovalResponse = {
    draftId: updated.draftId,
    status: updated.status,
    version: updated.version,
    withdrawnAt,
    idempotentReplay: false,
  };

  await deps.auditRepo.append({
    auditId: randomUUID(),
    tenantId: req.tenantId,
    draftId: req.draftId,
    operatorId: req.operatorId,
    action: 'draft.withdrawApproval',
    reason: req.reason ?? null,
    at: withdrawnAt,
  });

  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);

  return response;
}

export interface HandlerResult {
  ok: boolean;
  status: number;
  body: WithdrawApprovalResponse | { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

export function createWithdrawApprovalHandler(deps: HandlerDeps) {
  return async function withdrawApprovalHandler(input: unknown): Promise<HandlerResult> {
    try {
      const req = validateRequest(input);
      const body = await withdrawApprovalService(req, deps);
      return { ok: true, status: 200, body };
    } catch (err) {
      if (err instanceof ApiError) {
        const status =
          err.code === 'INVALID_ARGUMENT'
            ? 400
            : err.code === 'DRAFT_NOT_FOUND'
              ? 404
              : err.code === 'INVALID_STATE_TRANSITION'
                ? 409
                : err.code === 'IDEMPOTENCY_CONFLICT'
                  ? 409
                  : 500;
        return {
          ok: false,
          status,
          body: { code: err.code, message: err.message, details: err.details },
        };
      }
      return {
        ok: false,
        status: 500,
        body: { code: 'INTERNAL_ERROR', message: 'unexpected error' },
      };
    }
  };
}
