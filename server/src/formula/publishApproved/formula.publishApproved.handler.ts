import { createHash } from 'node:crypto';

export type FormulaStatus = 'draft' | 'approved' | 'published' | 'archived';

export interface FormulaRecord {
  formulaId: string;
  tenantId: string;
  version: number;
  status: FormulaStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

export interface PublishApprovedRequest {
  tenantId: string;
  formulaId: string;
  version: number;
  operatorId: string;
  idempotencyKey: string;
  comment?: string;
}

export interface PublishApprovedResponse {
  formulaId: string;
  version: number;
  status: FormulaStatus;
  publishedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ApiError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface FormulaRepo {
  findById(tenantId: string, formulaId: string, version: number): Promise<FormulaRecord | null>;
  markPublished(
    tenantId: string,
    formulaId: string,
    version: number,
    publishedAt: string,
  ): Promise<FormulaRecord>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<{ requestHash: string; response: PublishApprovedResponse } | null>;
  put(
    tenantId: string,
    key: string,
    requestHash: string,
    response: PublishApprovedResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  formulaRepo: FormulaRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const TENANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORMULA_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OPERATOR_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): ApiResult<PublishApprovedRequest> {
  if (!isRecord(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { tenantId, formulaId, version, operatorId, idempotencyKey, comment } = input;
  if (typeof tenantId !== 'string' || !TENANT_RE.test(tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } } };
  }
  if (typeof formulaId !== 'string' || !FORMULA_RE.test(formulaId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'formulaId is invalid', details: { field: 'formulaId' } } };
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'version must be a positive integer', details: { field: 'version' } } };
  }
  if (typeof operatorId !== 'string' || !OPERATOR_RE.test(operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid', details: { field: 'operatorId' } } };
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_RE.test(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  if (comment !== undefined && (typeof comment !== 'string' || comment.length > 1024)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'comment is invalid', details: { field: 'comment' } } };
  }
  const req: PublishApprovedRequest = { tenantId, formulaId, version, operatorId, idempotencyKey };
  if (typeof comment === 'string') {
    req.comment = comment;
  }
  return { ok: true, data: req };
}

function hashRequest(req: PublishApprovedRequest): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    formulaId: req.formulaId,
    version: req.version,
    operatorId: req.operatorId,
    comment: req.comment ?? null,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export class PublishApprovedService {
  constructor(private readonly deps: HandlerDeps) {}

  async execute(req: PublishApprovedRequest): Promise<ApiResult<PublishApprovedResponse>> {
    const requestHash = hashRequest(req);

    const existing = await this.deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: { ...existing.response, idempotentReplay: true } };
    }

    const record = await this.deps.formulaRepo.findById(req.tenantId, req.formulaId, req.version);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'formula version not found',
          details: { formulaId: req.formulaId, version: req.version },
        },
      };
    }

    if (record.status === 'published') {
      const publishedAt = record.publishedAt ?? record.updatedAt;
      const response: PublishApprovedResponse = {
        formulaId: record.formulaId,
        version: record.version,
        status: 'published',
        publishedAt,
        idempotentReplay: false,
      };
      await this.deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, requestHash, response);
      return { ok: true, data: response };
    }

    if (record.status !== 'approved') {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: 'only approved formula versions can be published',
          details: { currentStatus: record.status },
        },
      };
    }

    const publishedAt = this.deps.clock.now().toISOString();
    const updated = await this.deps.formulaRepo.markPublished(
      req.tenantId,
      req.formulaId,
      req.version,
      publishedAt,
    );

    const response: PublishApprovedResponse = {
      formulaId: updated.formulaId,
      version: updated.version,
      status: updated.status,
      publishedAt: updated.publishedAt ?? publishedAt,
      idempotentReplay: false,
    };
    await this.deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, requestHash, response);
    return { ok: true, data: response };
  }
}

export function createPublishApprovedHandler(deps: HandlerDeps) {
  const service = new PublishApprovedService(deps);
  return async function handler(input: unknown): Promise<ApiResult<PublishApprovedResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.execute(validated.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export const apiId = 'formula.publishApproved';
