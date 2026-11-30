import { randomUUID } from 'node:crypto';

/**
 * quality.exemptionBasis.uses.list
 *
 * 读取某条豁免依据（exemption basis）被引用的使用记录列表。
 * 键原则：读路径必须带 tenant + 分区键/锚定位（basisId 作为分区锚），
 * 禁止无 tenant 跨租户查询，禁止裸 UUID 查分区表，禁止无锚业务日期。
 */

export interface UsesListRequest {
  tenantId: string;
  basisId: string;
  /** 业务日期锚（YYYY-MM-DD），分区裁剪必需 */
  bizDate: string;
  page?: number;
  pageSize?: number;
  status?: string;
}

export interface ExemptionBasisUseItem {
  useId: string;
  basisId: string;
  tenantId: string;
  bizDate: string;
  refType: string;
  refId: string;
  status: string;
  createdAt: string;
}

export interface UsesListResponse {
  resultKind: 'ok';
  receiptId: string;
  idempotencyKey: string;
  tenantId: string;
  basisId: string;
  bizDate: string;
  page: number;
  pageSize: number;
  total: number;
  items: ExemptionBasisUseItem[];
}

export type UsesListErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TENANT_REQUIRED'
  | 'ANCHOR_REQUIRED'
  | 'NOT_FOUND';

export interface UsesListError {
  resultKind: 'error';
  code: UsesListErrorCode;
  message: string;
}

export type UsesListResult = UsesListResponse | UsesListError;

export function isUsesListError<T>(v: T | UsesListError): v is UsesListError {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as { resultKind?: unknown }).resultKind === 'error'
  );
}

/** 数据访问层：按 tenant + basisId + bizDate 锚定查询（分区裁剪） */
export interface UsesRepo {
  listByBasis(
    tenantId: string,
    basisId: string,
    bizDate: string,
    page: number,
    pageSize: number,
    status?: string,
  ): Promise<{ total: number; items: ExemptionBasisUseItem[] }>;
  basisExists(tenantId: string, basisId: string): Promise<boolean>;
}

export interface UsesListDeps {
  repo: UsesRepo;
  newId?: () => string;
  now?: () => Date;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function err(code: UsesListErrorCode, message: string): UsesListError {
  return { resultKind: 'error', code, message };
}

function normalizePage(v: unknown): number | null {
  if (v === undefined || v === null) return 1;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return null;
  return v;
}

function normalizePageSize(v: unknown): number | null {
  if (v === undefined || v === null) return 20;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 200) {
    return null;
  }
  return v;
}

export function createUsesListHandler(deps: UsesListDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function handler(req: UsesListRequest): Promise<UsesListResult> {
    // ---- 入参校验 ----
    if (req == null || typeof req !== 'object') {
      return err('INVALID_ARGUMENT', 'request body is required');
    }
    if (!isNonEmptyString(req.tenantId)) {
      return err('TENANT_REQUIRED', 'tenantId is required');
    }
    if (!isNonEmptyString(req.basisId) || !UUID_RE.test(req.basisId)) {
      return err('ANCHOR_REQUIRED', 'basisId must be a valid uuid anchor');
    }
    if (!isNonEmptyString(req.bizDate) || !DATE_RE.test(req.bizDate)) {
      return err('ANCHOR_REQUIRED', 'bizDate must be YYYY-MM-DD anchor');
    }
    const page = normalizePage(req.page);
    if (page === null) {
      return err('INVALID_ARGUMENT', 'page must be a positive integer');
    }
    const pageSize = normalizePageSize(req.pageSize);
    if (pageSize === null) {
      return err('INVALID_ARGUMENT', 'pageSize must be 1..200');
    }
    if (req.status !== undefined && !isNonEmptyString(req.status)) {
      return err('INVALID_ARGUMENT', 'status must be a non-empty string');
    }

    const tenantId = req.tenantId.trim();
    const basisId = req.basisId.trim();
    const bizDate = req.bizDate.trim();

    // ---- 业务编排 ----
    const exists = await deps.repo.basisExists(tenantId, basisId);
    if (!exists) {
      return err('NOT_FOUND', 'exemption basis not found for tenant');
    }

    const { total, items } = await deps.repo.listByBasis(
      tenantId,
      basisId,
      bizDate,
      page,
      pageSize,
      req.status,
    );

    const receiptId = newId();
    const idempotencyKey = `${tenantId}:${basisId}:${bizDate}:${page}:${pageSize}:${
      req.status ?? '*'
    }`;
    void now();

    return {
      resultKind: 'ok',
      receiptId,
      idempotencyKey,
      tenantId,
      basisId,
      bizDate,
      page,
      pageSize,
      total,
      items,
    };
  };
}

export type UsesListHandler = ReturnType<typeof createUsesListHandler>;
