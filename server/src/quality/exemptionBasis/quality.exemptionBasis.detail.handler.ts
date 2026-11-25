/**
 * quality.exemptionBasis.detail
 *
 * 质量域 - 豁免依据（exemptionBasis）明细查询接口。
 *
 * 分层说明（单文件实现，职责边界清晰）：
 *   - handler : 入参校验 + 编排 + 统一错误码
 *   - service : 幂等缓存 / 冲突检测 / 视图组装
 *   - repo    : 内存存储（Map），可替换为真实数据源
 *
 * 上下游约定：
 *   - 与 quality.exemptionBasis.createDraft 保持一致的回执结构：
 *     receiptId / idempotencyKey / resultKind
 *   - schema 已冻结：请求仅接受 exemptionBasisId / idempotencyKey / includeAudit
 */
import { createHash, randomUUID } from 'node:crypto';

export type ExemptionBasisStatus = 'DRAFT' | 'ACTIVE' | 'RETIRED';
export type ExemptionBasisType = 'LEGAL' | 'CUSTOMER' | 'CONTRACT' | 'INTERNAL';

export interface ExemptionBasisAuditEntry {
  at: string;
  actor: string;
  action: string;
  detail: string;
}

export interface ExemptionBasisRecord {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  basisType: ExemptionBasisType;
  description: string;
  status: ExemptionBasisStatus;
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  auditTrail: ExemptionBasisAuditEntry[];
}

export interface ExemptionBasisDetailView {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  basisType: ExemptionBasisType;
  description: string;
  status: ExemptionBasisStatus;
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  auditTrail: ExemptionBasisAuditEntry[] | null;
  retrievedAt: string;
}

export interface ExemptionBasisDetailRequest {
  exemptionBasisId: string;
  idempotencyKey?: string | null;
  includeAudit?: boolean;
}

export type ExemptionBasisDetailErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export type ExemptionBasisDetailCode = 'OK' | ExemptionBasisDetailErrorCode;

export interface ExemptionBasisDetailResponse {
  ok: boolean;
  code: ExemptionBasisDetailCode;
  message: string;
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'DETAIL';
  data: ExemptionBasisDetailView | null;
}

/* ------------------------------------------------------------------ */
/* repo: 内存数据访问层                                                */
/* ------------------------------------------------------------------ */

const REPO = new Map<string, ExemptionBasisRecord>();

function cloneRecord(record: ExemptionBasisRecord): ExemptionBasisRecord {
  return {
    ...record,
    auditTrail: record.auditTrail.map((entry) => ({ ...entry })),
  };
}

/** 写入/覆盖一条豁免依据（供初始化与测试夹具使用）。 */
export function putExemptionBasis(record: ExemptionBasisRecord): void {
  REPO.set(record.id, cloneRecord(record));
}

/** 按主键查询豁免依据，未命中返回 null。 */
export function findExemptionBasisById(id: string): ExemptionBasisRecord | null {
  const found = REPO.get(id);
  return found ? cloneRecord(found) : null;
}

function bootstrapSeed(): void {
  if (REPO.size > 0) {
    return;
  }
  const createdAt = '2024-01-05T02:00:00.000Z';
  putExemptionBasis({
    id: 'eb-0001',
    tenantId: 'tenant-default',
    code: 'EB-0001',
    name: 'Legal exemption for certified suppliers',
    basisType: 'LEGAL',
    description: 'IATF 16949 clause 8.4.2.4 exemption granted to certified sub-suppliers.',
    status: 'ACTIVE',
    version: 3,
    effectiveFrom: '2024-01-01T00:00:00.000Z',
    effectiveTo: null,
    createdAt,
    updatedAt: '2024-03-11T09:30:00.000Z',
    createdBy: 'u-qa-001',
    updatedBy: 'u-qa-007',
    auditTrail: [
      {
        at: createdAt,
        actor: 'u-qa-001',
        action: 'CREATED',
        detail: 'draft created from customer requirement',
      },
      {
        at: '2024-02-01T08:15:00.000Z',
        actor: 'u-qa-002',
        action: 'SUBMITTED',
        detail: 'submitted for quality review',
      },
      {
        at: '2024-03-11T09:30:00.000Z',
        actor: 'u-qa-007',
        action: 'ACTIVATED',
        detail: 'activated after quality sign-off',
      },
    ],
  });

  putExemptionBasis({
    id: 'eb-0002',
    tenantId: 'tenant-default',
    code: 'EB-0002',
    name: 'Customer waiver for incoming inspection',
    basisType: 'CUSTOMER',
    description: 'Customer waiver covering skip-lot incoming inspection for lot size <= 50.',
    status: 'DRAFT',
    version: 1,
    effectiveFrom: '2024-04-01T00:00:00.000Z',
    effectiveTo: '2025-12-31T00:00:00.000Z',
    createdAt: '2024-04-01T03:20:00.000Z',
    updatedAt: '2024-04-01T03:20:00.000Z',
    createdBy: 'u-qa-003',
    updatedBy: 'u-qa-003',
    auditTrail: [
      {
        at: '2024-04-01T03:20:00.000Z',
        actor: 'u-qa-003',
        action: 'CREATED',
        detail: 'draft created from customer waiver letter',
      },
    ],
  });
}

bootstrapSeed();

/* ------------------------------------------------------------------ */
/* service: 幂等缓存 + 视图组装                                        */
/* ------------------------------------------------------------------ */

interface NormalizedDetailRequest {
  exemptionBasisId: string;
  idempotencyKey: string | null;
  includeAudit: boolean;
}

type ValidationResult =
  | { ok: true; value: NormalizedDetailRequest }
  | { ok: false; message: string };

interface IdempotencyCacheEntry {
  fingerprint: string;
  response: ExemptionBasisDetailResponse;
}

const IDEMPOTENCY_CACHE = new Map<string, IdempotencyCacheEntry>();

/** 清空幂等回执缓存（运维/测试重置使用）。 */
export function clearIdempotencyCache(): void {
  IDEMPOTENCY_CACHE.clear();
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function validateRequest(input: unknown): ValidationResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, message: 'request body must be a plain object' };
  }
  const raw = input as Record<string, unknown>;

  const rawId = raw['exemptionBasisId'];
  if (typeof rawId !== 'string') {
    return { ok: false, message: 'exemptionBasisId is required and must be a string' };
  }
  const exemptionBasisId = rawId.trim();
  if (exemptionBasisId.length === 0) {
    return { ok: false, message: 'exemptionBasisId must not be empty' };
  }
  if (exemptionBasisId.length > 64) {
    return { ok: false, message: 'exemptionBasisId must be at most 64 characters' };
  }
  if (!ID_PATTERN.test(exemptionBasisId)) {
    return {
      ok: false,
      message: 'exemptionBasisId must match /^[A-Za-z0-9][A-Za-z0-9_-]*$/',
    };
  }

  const rawKey = raw['idempotencyKey'];
  let idempotencyKey: string | null = null;
  if (rawKey !== undefined && rawKey !== null) {
    if (typeof rawKey !== 'string') {
      return { ok: false, message: 'idempotencyKey must be a string when provided' };
    }
    const trimmed = rawKey.trim();
    if (trimmed.length === 0) {
      return { ok: false, message: 'idempotencyKey must not be empty when provided' };
    }
    if (trimmed.length > 128) {
      return { ok: false, message: 'idempotencyKey must be at most 128 characters' };
    }
    idempotencyKey = trimmed;
  }

  const rawAudit = raw['includeAudit'];
  let includeAudit = false;
  if (rawAudit !== undefined) {
    if (typeof rawAudit !== 'boolean') {
      return { ok: false, message: 'includeAudit must be a boolean when provided' };
    }
    includeAudit = rawAudit;
  }

  return { ok: true, value: { exemptionBasisId, idempotencyKey, includeAudit } };
}

function extractIdempotencyKey(input: unknown): string {
  if (typeof input === 'object' && input !== null) {
    const raw = (input as Record<string, unknown>)['idempotencyKey'];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return `auto-invalid-${randomUUID()}`;
}

function fingerprintOf(request: NormalizedDetailRequest): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        exemptionBasisId: request.exemptionBasisId,
        includeAudit: request.includeAudit,
      }),
    )
    .digest('hex');
}

function cloneResponse(response: ExemptionBasisDetailResponse): ExemptionBasisDetailResponse {
  return JSON.parse(JSON.stringify(response)) as ExemptionBasisDetailResponse;
}

function toView(
  record: ExemptionBasisRecord,
  includeAudit: boolean,
  retrievedAt: string,
): ExemptionBasisDetailView {
  return {
    id: record.id,
    tenantId: record.tenantId,
    code: record.code,
    name: record.name,
    basisType: record.basisType,
    description: record.description,
    status: record.status,
    version: record.version,
    effectiveFrom: record.effectiveFrom,
    effectiveTo: record.effectiveTo,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    createdBy: record.createdBy,
    updatedBy: record.updatedBy,
    auditTrail: includeAudit ? record.auditTrail.map((entry) => ({ ...entry })) : null,
    retrievedAt,
  };
}

function failure(
  code: ExemptionBasisDetailErrorCode,
  message: string,
  idempotencyKey: string,
): ExemptionBasisDetailResponse {
  return {
    ok: false,
    code,
    message,
    receiptId: `rcpt-detail-${randomUUID()}`,
    idempotencyKey,
    resultKind: 'DETAIL',
    data: null,
  };
}

/* ------------------------------------------------------------------ */
/* handler: 入参校验 + 编排                                            */
/* ------------------------------------------------------------------ */

export async function handler(input: unknown): Promise<ExemptionBasisDetailResponse> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return failure('INVALID_ARGUMENT', validated.message, extractIdempotencyKey(input));
  }

  const request = validated.value;
  const fingerprint = fingerprintOf(request);
  const idempotencyKey = request.idempotencyKey ?? `auto-${fingerprint.slice(0, 16)}`;
  const cacheKey = request.idempotencyKey;

  try {
    if (cacheKey !== null) {
      const cached = IDEMPOTENCY_CACHE.get(cacheKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          return failure(
            'IDEMPOTENCY_CONFLICT',
            'idempotencyKey was already used with a different request payload',
            idempotencyKey,
          );
        }
        return cloneResponse(cached.response);
      }
    }

    const record = findExemptionBasisById(request.exemptionBasisId);
    if (record === null) {
      return failure(
        'NOT_FOUND',
        `exemptionBasis ${request.exemptionBasisId} was not found`,
        idempotencyKey,
      );
    }

    const response: ExemptionBasisDetailResponse = {
      ok: true,
      code: 'OK',
      message: 'exemptionBasis detail loaded',
      receiptId: `rcpt-detail-${randomUUID()}`,
      idempotencyKey,
      resultKind: 'DETAIL',
      data: toView(record, request.includeAudit, new Date().toISOString()),
    };

    if (cacheKey !== null) {
      IDEMPOTENCY_CACHE.set(cacheKey, { fingerprint, response: cloneResponse(response) });
    }

    return response;
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'unexpected error while loading exemptionBasis detail';
    return failure('INTERNAL_ERROR', message, idempotencyKey);
  }
}

export default handler;
