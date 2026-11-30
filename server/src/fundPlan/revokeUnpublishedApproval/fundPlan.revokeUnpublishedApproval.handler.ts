import { randomUUID } from 'node:crypto';

export type FundPlanStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REVOKED' | 'PUBLISHED';

export interface FundPlanRecord {
  planId: string;
  tenantId: string;
  status: FundPlanStatus;
  published: boolean;
  version: number;
  updatedAt: string;
}

export interface RevokeUnpublishedApprovalRequest {
  tenantId: string;
  planId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface RevokeUnpublishedApprovalResponse {
  planId: string;
  status: FundPlanStatus;
  version: number;
  revokedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_ALREADY_PUBLISHED'
  | 'PLAN_NOT_PENDING_APPROVAL'
  | 'IDEMPOTENCY_CONFLICT';

export class FundPlanError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  constructor(code: ErrorCode, message: string, httpStatus: number) {
    super(message);
    this.name = 'FundPlanError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface FundPlanRepo {
  findById(tenantId: string, planId: string): Promise<FundPlanRecord | undefined>;
  updateStatus(
    tenantId: string,
    planId: string,
    expectedVersion: number,
    nextStatus: FundPlanStatus,
    updatedAt: string,
  ): Promise<FundPlanRecord | undefined>;
}

export interface IdempotencyStore {
  get(tenantId: string, key: string): Promise<RevokeUnpublishedApprovalResponse | undefined>;
  put(tenantId: string, key: string, value: RevokeUnpublishedApprovalResponse): Promise<void>;
}

export class InMemoryFundPlanRepo implements FundPlanRepo {
  private readonly rows = new Map<string, FundPlanRecord>();

  seed(record: FundPlanRecord): void {
    this.rows.set(`${record.tenantId}:${record.planId}`, { ...record });
  }

  async findById(tenantId: string, planId: string): Promise<FundPlanRecord | undefined> {
    const row = this.rows.get(`${tenantId}:${planId}`);
    return row ? { ...row } : undefined;
  }

  async updateStatus(
    tenantId: string,
    planId: string,
    expectedVersion: number,
    nextStatus: FundPlanStatus,
    updatedAt: string,
  ): Promise<FundPlanRecord | undefined> {
    const key = `${tenantId}:${planId}`;
    const row = this.rows.get(key);
    if (!row || row.version !== expectedVersion) {
      return undefined;
    }
    const next: FundPlanRecord = {
      ...row,
      status: nextStatus,
      version: row.version + 1,
      updatedAt,
    };
    this.rows.set(key, next);
    return { ...next };
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, RevokeUnpublishedApprovalResponse>();

  async get(tenantId: string, key: string): Promise<RevokeUnpublishedApprovalResponse | undefined> {
    const value = this.entries.get(`${tenantId}:${key}`);
    return value ? { ...value } : undefined;
  }

  async put(tenantId: string, key: string, value: RevokeUnpublishedApprovalResponse): Promise<void> {
    this.entries.set(`${tenantId}:${key}`, { ...value });
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new FundPlanError('INVALID_ARGUMENT', `field '${field}' must be a non-empty string`, 400);
  }
  return value.trim();
}

function assertId(value: unknown, field: string): string {
  const v = assertNonEmptyString(value, field);
  if (!ID_PATTERN.test(v)) {
    throw new FundPlanError('INVALID_ARGUMENT', `field '${field}' has invalid format`, 400);
  }
  return v;
}

export function validateRequest(input: unknown): RevokeUnpublishedApprovalRequest {
  if (typeof input !== 'object' || input === null) {
    throw new FundPlanError('INVALID_ARGUMENT', 'request body must be an object', 400);
  }
  const raw = input as Record<string, unknown>;
  const tenantId = assertId(raw.tenantId, 'tenantId');
  const planId = assertId(raw.planId, 'planId');
  const operatorId = assertId(raw.operatorId, 'operatorId');
  const idempotencyKey = assertId(raw.idempotencyKey, 'idempotencyKey');
  let reason: string | undefined;
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      throw new FundPlanError('INVALID_ARGUMENT', "field 'reason' must be a string", 400);
    }
    const trimmed = raw.reason.trim();
    if (trimmed.length > 500) {
      throw new FundPlanError('INVALID_ARGUMENT', "field 'reason' exceeds 500 chars", 400);
    }
    reason = trimmed.length > 0 ? trimmed : undefined;
  }
  return { tenantId, planId, operatorId, reason, idempotencyKey };
}

export interface RevokeDeps {
  repo: FundPlanRepo;
  idempotency: IdempotencyStore;
  now?: () => string;
}

export async function revokeUnpublishedApprovalService(
  req: RevokeUnpublishedApprovalRequest,
  deps: RevokeDeps,
): Promise<RevokeUnpublishedApprovalResponse> {
  const now = deps.now ?? (() => new Date().toISOString());

  const replay = await deps.idempotency.get(req.tenantId, req.idempotencyKey);
  if (replay) {
    if (replay.planId !== req.planId) {
      throw new FundPlanError(
        'IDEMPOTENCY_CONFLICT',
        'idempotency key already used for a different plan',
        409,
      );
    }
    return { ...replay, idempotentReplay: true };
  }

  const plan = await deps.repo.findById(req.tenantId, req.planId);
  if (!plan) {
    throw new FundPlanError('PLAN_NOT_FOUND', `fund plan '${req.planId}' not found`, 404);
  }
  if (plan.published) {
    throw new FundPlanError(
      'PLAN_ALREADY_PUBLISHED',
      `fund plan '${req.planId}' is already published and cannot be revoked`,
      409,
    );
  }
  if (plan.status !== 'PENDING_APPROVAL') {
    throw new FundPlanError(
      'PLAN_NOT_PENDING_APPROVAL',
      `fund plan '${req.planId}' is in status '${plan.status}', expected 'PENDING_APPROVAL'`,
      409,
    );
  }

  const revokedAt = now();
  const updated = await deps.repo.updateStatus(
    req.tenantId,
    req.planId,
    plan.version,
    'REVOKED',
    revokedAt,
  );
  if (!updated) {
    throw new FundPlanError(
      'PLAN_NOT_PENDING_APPROVAL',
      `fund plan '${req.planId}' was modified concurrently, retry`,
      409,
    );
  }

  const response: RevokeUnpublishedApprovalResponse = {
    planId: updated.planId,
    status: updated.status,
    version: updated.version,
    revokedAt,
    idempotentReplay: false,
  };
  await deps.idempotency.put(req.tenantId, req.idempotencyKey, response);
  return response;
}

export interface HandlerResult {
  status: number;
  body: RevokeUnpublishedApprovalResponse | { code: ErrorCode; message: string; traceId: string };
}

export async function revokeUnpublishedApprovalHandler(
  input: unknown,
  deps: RevokeDeps,
): Promise<HandlerResult> {
  const traceId = randomUUID();
  try {
    const req = validateRequest(input);
    const result = await revokeUnpublishedApprovalService(req, deps);
    return { status: 200, body: result };
  } catch (err) {
    if (err instanceof FundPlanError) {
      return {
        status: err.httpStatus,
        body: { code: err.code, message: err.message, traceId },
      };
    }
    const message = err instanceof Error ? err.message : 'internal error';
    return {
      status: 500,
      body: { code: 'INVALID_ARGUMENT', message, traceId },
    };
  }
}
