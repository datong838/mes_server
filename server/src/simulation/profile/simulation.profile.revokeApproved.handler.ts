import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface RevokeApprovedRequest {
  profileId: string;
  approvalId: string;
  reason: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface RevokeApprovedResponse {
  profileId: string;
  approvalId: string;
  status: 'REVOKED';
  revokedAt: string;
  revokedBy: string;
  reason: string;
  idempotentReplay: boolean;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface ProfileApprovalRecord {
  profileId: string;
  approvalId: string;
  status: 'PENDING' | 'APPROVED' | 'REVOKED';
  approvedBy: string;
  approvedAt: string;
  revokedAt?: string;
  revokedBy?: string;
  revokeReason?: string;
}

export interface ProfileApprovalRepo {
  findById(profileId: string, approvalId: string): Promise<ProfileApprovalRecord | null>;
  saveRevoked(record: ProfileApprovalRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<RevokeApprovedResponse | null>;
  put(key: string, value: RevokeApprovedResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: ProfileApprovalRepo;
  idempotency: IdempotencyStore;
  clock: Clock;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<RevokeApprovedResponse> {
  return { ok: false, error: { code: 'INVALID_INPUT', message, details } };
}

function validate(input: unknown): HandlerResult<RevokeApprovedResponse> | RevokeApprovedRequest {
  if (input == null || typeof input !== 'object') {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of ['profileId', 'approvalId', 'reason', 'operatorId', 'idempotencyKey'] as const) {
    if (!isNonEmptyString(raw[field])) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return invalid('missing or invalid required fields', { fields: missing });
  }
  return {
    profileId: (raw.profileId as string).trim(),
    approvalId: (raw.approvalId as string).trim(),
    reason: (raw.reason as string).trim(),
    operatorId: (raw.operatorId as string).trim(),
    idempotencyKey: (raw.idempotencyKey as string).trim(),
  };
}

export class RevokeApprovedService {
  constructor(private readonly deps: HandlerDeps) {}

  async execute(req: RevokeApprovedRequest): Promise<HandlerResult<RevokeApprovedResponse>> {
    const cached = await this.deps.idempotency.get(req.idempotencyKey);
    if (cached != null) {
      return { ok: true, data: { ...cached, idempotentReplay: true } };
    }

    const record = await this.deps.repo.findById(req.profileId, req.approvalId);
    if (record == null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'profile approval not found',
          details: { profileId: req.profileId, approvalId: req.approvalId },
        },
      };
    }

    if (record.status === 'PENDING') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'approval is not in APPROVED state',
          details: { status: record.status },
        },
      };
    }

    if (record.status === 'REVOKED') {
      const replay: RevokeApprovedResponse = {
        profileId: record.profileId,
        approvalId: record.approvalId,
        status: 'REVOKED',
        revokedAt: record.revokedAt ?? this.deps.clock.now().toISOString(),
        revokedBy: record.revokedBy ?? req.operatorId,
        reason: record.revokeReason ?? req.reason,
        idempotentReplay: true,
      };
      await this.deps.idempotency.put(req.idempotencyKey, replay);
      return { ok: true, data: replay };
    }

    const revokedAt = this.deps.clock.now().toISOString();
    const updated: ProfileApprovalRecord = {
      ...record,
      status: 'REVOKED',
      revokedAt,
      revokedBy: req.operatorId,
      revokeReason: req.reason,
    };
    await this.deps.repo.saveRevoked(updated);

    const response: RevokeApprovedResponse = {
      profileId: updated.profileId,
      approvalId: updated.approvalId,
      status: 'REVOKED',
      revokedAt,
      revokedBy: req.operatorId,
      reason: req.reason,
      idempotentReplay: false,
    };
    await this.deps.idempotency.put(req.idempotencyKey, response);
    return { ok: true, data: response };
  }
}

export async function revokeApprovedHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RevokeApprovedResponse>> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult<RevokeApprovedResponse>;
  }
  const req = validated as RevokeApprovedRequest;
  try {
    const service = new RevokeApprovedService(deps);
    return await service.execute(req);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export const apiId = 'simulation.profile.revokeApproved' as const;

export function newIdempotencyKey(): string {
  return randomUUID();
}
