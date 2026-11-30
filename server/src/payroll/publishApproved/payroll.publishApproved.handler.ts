import { randomUUID } from 'node:crypto';

/**
 * payroll.publishApproved
 *
 * 发布已审批的工资单批次：把处于 APPROVED 状态的工资单批次置为 PUBLISHED，
 * 并写入发布审计记录。数据访问通过注入的 repo 完成（真实实现由 DDL 冻结表结构提供）。
 */

export type PayrollBatchStatus = 'DRAFT' | 'PENDING' | 'APPROVED' | 'PUBLISHED' | 'REJECTED';

export interface PayrollBatchRecord {
  batchId: string;
  tenantId: string;
  period: string;
  status: PayrollBatchStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  version: number;
}

export interface PublishApprovedRequest {
  tenantId: string;
  batchId: string;
  operatorId: string;
  comment?: string;
}

export interface PublishApprovedResponse {
  batchId: string;
  tenantId: string;
  status: PayrollBatchStatus;
  publishedAt: string;
  auditId: string;
}

export interface PublishAuditRecord {
  auditId: string;
  tenantId: string;
  batchId: string;
  operatorId: string;
  action: 'PUBLISH_APPROVED';
  comment: string | null;
  createdAt: string;
}

export interface PayrollPublishRepo {
  findBatch(tenantId: string, batchId: string): Promise<PayrollBatchRecord | null>;
  markPublished(
    tenantId: string,
    batchId: string,
    expectedVersion: number,
    publishedAt: string,
  ): Promise<PayrollBatchRecord | null>;
  insertAudit(record: PublishAuditRecord): Promise<void>;
  findAuditByBatch(tenantId: string, batchId: string): Promise<PublishAuditRecord | null>;
}

export type PayrollErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BATCH_NOT_FOUND'
  | 'INVALID_STATUS'
  | 'CONFLICT'
  | 'INTERNAL';

export interface PayrollError {
  code: PayrollErrorCode;
  message: string;
}

export interface HandlerResult<T> {
  ok: boolean;
  data?: T;
  error?: PayrollError;
}

export interface HandlerDeps {
  repo: PayrollPublishRepo;
  now?: () => Date;
  newId?: () => string;
}

/** 泛型类型守卫：入参泛型化，避免收窄失败。 */
export function isPayrollError<T>(v: T | PayrollError): v is PayrollError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: PayrollErrorCode, message: string): HandlerResult<never> {
  return { ok: false, error: { code, message } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): PublishApprovedRequest | PayrollError {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.batchId)) {
    return { code: 'INVALID_ARGUMENT', message: 'batchId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (raw.comment !== undefined && raw.comment !== null && typeof raw.comment !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'comment must be a string' };
  }
  const comment = typeof raw.comment === 'string' ? raw.comment : undefined;
  return {
    tenantId: raw.tenantId,
    batchId: raw.batchId,
    operatorId: raw.operatorId,
    ...(comment !== undefined ? { comment } : {}),
  };
}

export async function publishApproved(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<PublishApprovedResponse>> {
  const validated = validateRequest(input);
  if (isPayrollError(validated)) {
    return fail(validated.code, validated.message);
  }
  const req = validated;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    const batch = await deps.repo.findBatch(req.tenantId, req.batchId);
    if (batch === null) {
      return fail('BATCH_NOT_FOUND', `batch ${req.batchId} not found`);
    }

    // 幂等：已发布则直接返回既有审计记录，不重复写入。
    if (batch.status === 'PUBLISHED') {
      const existing = await deps.repo.findAuditByBatch(req.tenantId, req.batchId);
      const publishedAt = batch.publishedAt ?? now().toISOString();
      return {
        ok: true,
        data: {
          batchId: batch.batchId,
          tenantId: batch.tenantId,
          status: 'PUBLISHED',
          publishedAt,
          auditId: existing ? existing.auditId : newId(),
        },
      };
    }

    if (batch.status !== 'APPROVED') {
      return fail(
        'INVALID_STATUS',
        `batch ${req.batchId} status is ${batch.status}, expected APPROVED`,
      );
    }

    const publishedAt = now().toISOString();
    const updated = await deps.repo.markPublished(
      req.tenantId,
      req.batchId,
      batch.version,
      publishedAt,
    );
    if (updated === null) {
      return fail('CONFLICT', `batch ${req.batchId} was modified concurrently`);
    }

    const audit: PublishAuditRecord = {
      auditId: newId(),
      tenantId: req.tenantId,
      batchId: req.batchId,
      operatorId: req.operatorId,
      action: 'PUBLISH_APPROVED',
      comment: req.comment ?? null,
      createdAt: publishedAt,
    };
    await deps.repo.insertAudit(audit);

    return {
      ok: true,
      data: {
        batchId: updated.batchId,
        tenantId: updated.tenantId,
        status: updated.status,
        publishedAt: updated.publishedAt ?? publishedAt,
        auditId: audit.auditId,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL', message);
  }
}

export default publishApproved;
