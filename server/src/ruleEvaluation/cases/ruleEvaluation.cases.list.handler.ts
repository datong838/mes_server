import { z } from 'zod';

/**
 * ruleEvaluation.cases.list
 *
 * 读路径键原则（最高优先级）：
 *  - 必须携带 tenantId（禁止跨租户查询）
 *  - 必须携带分区/锚定位键：ruleSetId（分区锚）+ businessDate（业务日期锚）
 *  - 禁止裸 UUID 查分区表：ruleSetId 必须与 tenantId + businessDate 组合使用
 */

export const RULE_EVALUATION_CASES_LIST_ERROR = {
  INVALID_INPUT: 'RULE_EVALUATION_CASES_LIST_INVALID_INPUT',
  TENANT_REQUIRED: 'RULE_EVALUATION_CASES_LIST_TENANT_REQUIRED',
  ANCHOR_REQUIRED: 'RULE_EVALUATION_CASES_LIST_ANCHOR_REQUIRED',
  REPO_FAILURE: 'RULE_EVALUATION_CASES_LIST_REPO_FAILURE',
} as const;

export type RuleEvaluationCasesListErrorCode =
  (typeof RULE_EVALUATION_CASES_LIST_ERROR)[keyof typeof RULE_EVALUATION_CASES_LIST_ERROR];

export interface RuleEvaluationCaseItem {
  caseId: string;
  tenantId: string;
  ruleSetId: string;
  businessDate: string;
  caseCode: string;
  status: 'PASS' | 'FAIL' | 'SKIPPED';
  evaluatedAt: string;
}

export interface RuleEvaluationCasesListRequest {
  tenantId: string;
  ruleSetId: string;
  businessDate: string;
  status?: 'PASS' | 'FAIL' | 'SKIPPED';
  cursor?: string;
  limit?: number;
}

export interface RuleEvaluationCasesListResponse {
  items: RuleEvaluationCaseItem[];
  nextCursor: string | null;
  total: number;
}

export type RuleEvaluationCasesListResult =
  | { ok: true; data: RuleEvaluationCasesListResponse }
  | { ok: false; errorCode: RuleEvaluationCasesListErrorCode; message: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const requestSchema = z
  .object({
    tenantId: z.string().regex(UUID_RE, 'tenantId must be a UUID'),
    ruleSetId: z.string().regex(UUID_RE, 'ruleSetId must be a UUID'),
    businessDate: z.string().regex(DATE_RE, 'businessDate must be YYYY-MM-DD'),
    status: z.enum(['PASS', 'FAIL', 'SKIPPED']).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

/** 分区锚定位键：tenant + ruleSetId + businessDate 三者缺一不可 */
export interface CasesListAnchor {
  tenantId: string;
  ruleSetId: string;
  businessDate: string;
}

/** repo 层：数据访问接口（由 DDL 冻结表结构实现，此处定义契约） */
export interface RuleEvaluationCasesRepo {
  listByAnchor(
    anchor: CasesListAnchor,
    filter: { status?: 'PASS' | 'FAIL' | 'SKIPPED'; cursor?: string; limit: number },
  ): Promise<{ items: RuleEvaluationCaseItem[]; nextCursor: string | null; total: number }>;
}

const DEFAULT_LIMIT = 50;

function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map((p) => Number.parseInt(p, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/** handler：入参校验 + 编排 */
export async function ruleEvaluationCasesListHandler(
  rawInput: unknown,
  repo: RuleEvaluationCasesRepo,
): Promise<RuleEvaluationCasesListResult> {
  const parsed = requestSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join('.') ?? '';
    if (path === 'tenantId') {
      return {
        ok: false,
        errorCode: RULE_EVALUATION_CASES_LIST_ERROR.TENANT_REQUIRED,
        message: 'tenantId is required and must be a valid UUID',
      };
    }
    if (path === 'ruleSetId' || path === 'businessDate') {
      return {
        ok: false,
        errorCode: RULE_EVALUATION_CASES_LIST_ERROR.ANCHOR_REQUIRED,
        message: `${path} is required as partition anchor`,
      };
    }
    return {
      ok: false,
      errorCode: RULE_EVALUATION_CASES_LIST_ERROR.INVALID_INPUT,
      message: issue?.message ?? 'invalid input',
    };
  }

  const input = parsed.data;
  if (!isValidDate(input.businessDate)) {
    return {
      ok: false,
      errorCode: RULE_EVALUATION_CASES_LIST_ERROR.ANCHOR_REQUIRED,
      message: 'businessDate is not a valid calendar date',
    };
  }

  const anchor: CasesListAnchor = {
    tenantId: input.tenantId,
    ruleSetId: input.ruleSetId,
    businessDate: input.businessDate,
  };

  try {
    const page = await repo.listByAnchor(anchor, {
      status: input.status,
      cursor: input.cursor,
      limit: input.limit ?? DEFAULT_LIMIT,
    });
    return {
      ok: true,
      data: {
        items: page.items,
        nextCursor: page.nextCursor,
        total: page.total,
      },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: RULE_EVALUATION_CASES_LIST_ERROR.REPO_FAILURE,
      message: err instanceof Error ? err.message : 'repo failure',
    };
  }
}
