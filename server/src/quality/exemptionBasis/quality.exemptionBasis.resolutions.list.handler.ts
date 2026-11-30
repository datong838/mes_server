import { z } from 'zod';

export const ListErrorCode = {
  INVALID_REQUEST: 'INVALID_REQUEST',
  TENANT_REQUIRED: 'TENANT_REQUIRED',
  ANCHOR_REQUIRED: 'ANCHOR_REQUIRED',
  DATE_RANGE_INVALID: 'DATE_RANGE_INVALID',
  REPO_FAILURE: 'REPO_FAILURE',
} as const;
export type ListErrorCode = (typeof ListErrorCode)[keyof typeof ListErrorCode];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const ListRequestSchema = z.object({
  tenantId: z.string().min(1),
  exemptionBasisId: z.string().min(1),
  effectiveFrom: z.string().regex(ISO_DATE),
  effectiveTo: z.string().regex(ISO_DATE),
  status: z.enum(['DRAFT', 'ACTIVE', 'SUPERSEDED', 'REVOKED']).optional(),
  resolutionKind: z.enum(['APPROVE', 'REJECT', 'WAIVE', 'ESCALATE']).optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).optional(),
});
export type ListRequest = z.infer<typeof ListRequestSchema>;

export interface ResolutionItem {
  resolutionId: string;
  tenantId: string;
  exemptionBasisId: string;
  resolutionKind: 'APPROVE' | 'REJECT' | 'WAIVE' | 'ESCALATE';
  status: 'DRAFT' | 'ACTIVE' | 'SUPERSEDED' | 'REVOKED';
  effectiveFrom: string;
  effectiveTo: string | null;
  decidedBy: string;
  decidedAt: string;
  remark: string | null;
}

export interface ListResponse {
  resultKind: 'LIST';
  tenantId: string;
  exemptionBasisId: string;
  items: ResolutionItem[];
  page: number;
  pageSize: number;
  total: number;
  idempotencyKey: string | null;
}

export type HandlerResult =
  | { ok: true; data: ListResponse }
  | { ok: false; error: { code: ListErrorCode; message: string } };

export interface ResolutionRepo {
  /**
   * 按 tenant + exemptionBasisId（分区锚）+ 业务日期区间查询。
   * 实现方必须保证 SQL 命中分区：WHERE tenant_id = $1 AND exemption_basis_id = $2
   *   AND effective_from <= $to AND (effective_to IS NULL OR effective_to >= $from)
   */
  listByAnchor(query: {
    tenantId: string;
    exemptionBasisId: string;
    effectiveFrom: string;
    effectiveTo: string;
    status?: ResolutionItem['status'];
    resolutionKind?: ResolutionItem['resolutionKind'];
    offset: number;
    limit: number;
  }): Promise<{ items: ResolutionItem[]; total: number }>;
}

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;

interface IdempotencyEntry {
  fingerprint: string;
  response: ListResponse;
}

const idempotencyStore = new Map<string, IdempotencyEntry>();

export function __resetIdempotencyStoreForTest(): void {
  idempotencyStore.clear();
}

function fail(code: ListErrorCode, message: string): HandlerResult {
  return { ok: false, error: { code, message } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fingerprintOf(req: ListRequest): string {
  return JSON.stringify({
    tenantId: req.tenantId,
    exemptionBasisId: req.exemptionBasisId,
    effectiveFrom: req.effectiveFrom,
    effectiveTo: req.effectiveTo,
    status: req.status ?? null,
    resolutionKind: req.resolutionKind ?? null,
    page: req.page ?? DEFAULT_PAGE,
    pageSize: req.pageSize ?? DEFAULT_PAGE_SIZE,
  });
}

export async function handler(
  raw: unknown,
  repo: ResolutionRepo,
): Promise<HandlerResult> {
  if (!isPlainObject(raw)) {
    return fail(ListErrorCode.INVALID_REQUEST, 'request body must be an object');
  }

  const parsed = ListRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return fail(
      ListErrorCode.INVALID_REQUEST,
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const req: ListRequest = parsed.data;

  if (req.tenantId.trim().length === 0) {
    return fail(ListErrorCode.TENANT_REQUIRED, 'tenantId is required');
  }
  if (req.exemptionBasisId.trim().length === 0) {
    return fail(ListErrorCode.ANCHOR_REQUIRED, 'exemptionBasisId anchor is required');
  }
  if (req.effectiveFrom > req.effectiveTo) {
    return fail(
      ListErrorCode.DATE_RANGE_INVALID,
      'effectiveFrom must be <= effectiveTo',
    );
  }

  const page = req.page ?? DEFAULT_PAGE;
  const pageSize = req.pageSize ?? DEFAULT_PAGE_SIZE;
  const offset = (page - 1) * pageSize;

  const idempotencyKey = req.idempotencyKey ?? null;
  const fingerprint = fingerprintOf(req);

  if (idempotencyKey !== null) {
    const cached = idempotencyStore.get(idempotencyKey);
    if (cached !== undefined) {
      if (cached.fingerprint !== fingerprint) {
        return fail(
          ListErrorCode.INVALID_REQUEST,
          'idempotencyKey reused with different request payload',
        );
      }
      return { ok: true, data: cached.response };
    }
  }

  let result: { items: ResolutionItem[]; total: number };
  try {
    result = await repo.listByAnchor({
      tenantId: req.tenantId,
      exemptionBasisId: req.exemptionBasisId,
      effectiveFrom: req.effectiveFrom,
      effectiveTo: req.effectiveTo,
      status: req.status,
      resolutionKind: req.resolutionKind,
      offset,
      limit: pageSize,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'repository failure';
    return fail(ListErrorCode.REPO_FAILURE, message);
  }

  const response: ListResponse = {
    resultKind: 'LIST',
    tenantId: req.tenantId,
    exemptionBasisId: req.exemptionBasisId,
    items: result.items,
    page,
    pageSize,
    total: result.total,
    idempotencyKey,
  };

  if (idempotencyKey !== null) {
    idempotencyStore.set(idempotencyKey, { fingerprint, response });
  }

  return { ok: true, data: response };
}

export default handler;
