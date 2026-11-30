import { z } from 'zod';

/**
 * customerConfirmation.case.get
 *
 * 读路径键原则（最高优先级）：
 *  - 必须携带 tenantId（禁止跨租户查询）
 *  - 必须携带分区/锚定位键：caseId（业务主键，非裸 UUID 直查分区表需配合 tenant + 业务日期）
 *  - 必须携带业务日期锚点 bizDate（YYYY-MM-DD），用于命中目标分区
 */

export const ERROR_CODES = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  TENANT_REQUIRED: 'TENANT_REQUIRED',
  ANCHOR_REQUIRED: 'ANCHOR_REQUIRED',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

const uuidRe = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const dateRe = /^\d{4}-\d{2}-\d{2}$/;

const GetRequestSchema = z
  .object({
    tenantId: z.string().min(1, 'tenantId is required'),
    caseId: z.string().regex(uuidRe, 'caseId must be a UUID'),
    bizDate: z.string().regex(dateRe, 'bizDate must be YYYY-MM-DD'),
  })
  .strict();

export type GetCaseRequest = z.infer<typeof GetRequestSchema>;

export interface CustomerConfirmationCase {
  tenantId: string;
  caseId: string;
  bizDate: string;
  caseNo: string;
  customerId: string;
  status: 'DRAFT' | 'PENDING' | 'CONFIRMED' | 'REJECTED';
  confirmedAt: string | null;
  updatedAt: string;
}

/** 数据访问层（repo）：按 tenant + 分区锚定位查询 */
export interface CaseRepo {
  findByTenantAndAnchor(params: {
    tenantId: string;
    caseId: string;
    bizDate: string;
  }): Promise<CustomerConfirmationCase | null>;
}

/** 业务层（service） */
export interface CaseService {
  getCase(req: GetCaseRequest): Promise<CustomerConfirmationCase | null>;
}

export function createCaseService(repo: CaseRepo): CaseService {
  return {
    async getCase(req: GetCaseRequest): Promise<CustomerConfirmationCase | null> {
      // 键原则：tenant + 分区锚定位（caseId + bizDate）
      return repo.findByTenantAndAnchor({
        tenantId: req.tenantId,
        caseId: req.caseId,
        bizDate: req.bizDate,
      });
    },
  };
}

/** handler：入参校验 + 编排 + 错误码 */
export function createGetCaseHandler(service: CaseService) {
  return async function getCaseHandler(rawInput: unknown): Promise<HandlerResult<CustomerConfirmationCase>> {
    const parsed = GetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }));
      const hasTenantIssue = issues.some((i) => i.path === 'tenantId');
      const hasAnchorIssue = issues.some((i) => i.path === 'caseId' || i.path === 'bizDate');
      const code: ErrorCode = hasTenantIssue
        ? ERROR_CODES.TENANT_REQUIRED
        : hasAnchorIssue
          ? ERROR_CODES.ANCHOR_REQUIRED
          : ERROR_CODES.INVALID_ARGUMENT;
      return {
        ok: false,
        error: { code, message: 'invalid request', details: { issues } },
      };
    }

    try {
      const row = await service.getCase(parsed.data);
      if (!row) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.NOT_FOUND,
            message: 'customer confirmation case not found',
            details: {
              tenantId: parsed.data.tenantId,
              caseId: parsed.data.caseId,
              bizDate: parsed.data.bizDate,
            },
          },
        };
      }
      return { ok: true, data: row };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: ERROR_CODES.INTERNAL,
          message: err instanceof Error ? err.message : 'internal error',
        },
      };
    }
  };
}

export type GetCaseHandler = ReturnType<typeof createGetCaseHandler>;
