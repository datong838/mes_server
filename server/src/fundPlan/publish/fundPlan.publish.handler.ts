import { randomUUID } from 'node:crypto';

export type FundPlanStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export interface FundPlanRecord {
  id: string;
  planNo: string;
  name: string;
  status: FundPlanStatus;
  version: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface PublishFundPlanRequest {
  planId: string;
  operatorId: string;
  remark?: string;
}

export interface PublishFundPlanResponse {
  planId: string;
  planNo: string;
  status: FundPlanStatus;
  version: number;
  publishedAt: string;
}

export type FundPlanErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PLAN_NOT_FOUND'
  | 'ALREADY_PUBLISHED'
  | 'INVALID_STATUS'
  | 'CONFLICT';

export interface FundPlanError {
  code: FundPlanErrorCode;
  message: string;
}

export function isFundPlanError<T>(v: T | FundPlanError): v is FundPlanError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

export interface FundPlanRepo {
  findById(id: string): Promise<FundPlanRecord | null>;
  markPublished(id: string, publishedAt: string, version: number): Promise<FundPlanRecord | null>;
}

export interface PublishDeps {
  repo: FundPlanRepo;
  newId?: () => string;
  now?: () => Date;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): PublishFundPlanRequest | FundPlanError {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.planId)) {
    return { code: 'INVALID_ARGUMENT', message: 'planId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'remark must be a string' };
  }
  const req: PublishFundPlanRequest = {
    planId: raw.planId.trim(),
    operatorId: raw.operatorId.trim(),
  };
  if (typeof raw.remark === 'string') {
    req.remark = raw.remark;
  }
  return req;
}

export async function publishFundPlan(
  input: unknown,
  deps: PublishDeps,
): Promise<PublishFundPlanResponse | FundPlanError> {
  const validated = validateRequest(input);
  if (isFundPlanError(validated)) {
    return validated;
  }

  const plan = await deps.repo.findById(validated.planId);
  if (plan === null) {
    return { code: 'PLAN_NOT_FOUND', message: `fund plan ${validated.planId} not found` };
  }
  if (plan.status === 'PUBLISHED') {
    return { code: 'ALREADY_PUBLISHED', message: `fund plan ${plan.planNo} already published` };
  }
  if (plan.status !== 'DRAFT') {
    return { code: 'INVALID_STATUS', message: `fund plan ${plan.planNo} status ${plan.status} cannot be published` };
  }

  const nowFn = deps.now ?? (() => new Date());
  const publishedAt = nowFn().toISOString();
  const nextVersion = plan.version + 1;

  const updated = await deps.repo.markPublished(plan.id, publishedAt, nextVersion);
  if (updated === null) {
    return { code: 'CONFLICT', message: `fund plan ${plan.planNo} was modified concurrently` };
  }

  return {
    planId: updated.id,
    planNo: updated.planNo,
    status: updated.status,
    version: updated.version,
    publishedAt: updated.publishedAt ?? publishedAt,
  };
}

export interface HandlerContext {
  repo: FundPlanRepo;
  newId?: () => string;
  now?: () => Date;
}

export interface HandlerResult {
  status: number;
  body: PublishFundPlanResponse | FundPlanError;
}

const STATUS_BY_CODE: Record<FundPlanErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  PLAN_NOT_FOUND: 404,
  ALREADY_PUBLISHED: 409,
  INVALID_STATUS: 409,
  CONFLICT: 409,
};

export async function handlePublishFundPlan(
  input: unknown,
  ctx: HandlerContext,
): Promise<HandlerResult> {
  const newId = ctx.newId ?? randomUUID;
  const deps: PublishDeps = { repo: ctx.repo };
  if (ctx.now !== undefined) {
    deps.now = ctx.now;
  }
  void newId;

  const result = await publishFundPlan(input, deps);
  if (isFundPlanError(result)) {
    return { status: STATUS_BY_CODE[result.code], body: result };
  }
  return { status: 200, body: result };
}
