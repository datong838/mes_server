import { z } from 'zod';

/**
 * formula.checkRun.get
 * 读取一次公式校验运行（check run）的详情。
 *
 * 键原则（最高优先级）：读路径必须带 tenant + 分区键/锚定位。
 *  - tenantId 必填（禁跨租户）
 *  - runId 为分区表主键，必须与 tenantId 组合定位（禁裸 UUID 查分区表）
 *  - businessDate 为业务日期锚（禁无锚业务日期），用于命中目标分区
 */

export type CheckRunStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface CheckRunRecord {
  tenantId: string;
  runId: string;
  businessDate: string; // YYYY-MM-DD
  formulaId: string;
  status: CheckRunStatus;
  checkedCount: number;
  failedCount: number;
  message: string | null;
  createdAt: string; // ISO8601
  updatedAt: string; // ISO8601
}

export interface CheckRunGetRequest {
  tenantId: string;
  runId: string;
  businessDate: string;
}

export interface CheckRunGetResponse {
  run: CheckRunRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'TENANT_MISMATCH'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 数据访问层（repo）：按 tenant + 分区锚定位，禁止裸 UUID 查询。 */
export interface CheckRunRepo {
  findByTenantAndRun(
    tenantId: string,
    runId: string,
    businessDate: string,
  ): Promise<CheckRunRecord | null>;
}

const uuidRe =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const dateRe = /^\d{4}-\d{2}-\d{2}$/;

const requestSchema = z.object({
  tenantId: z.string().min(1, 'tenantId is required'),
  runId: z.string().regex(uuidRe, 'runId must be a UUID'),
  businessDate: z
    .string()
    .regex(dateRe, 'businessDate must be YYYY-MM-DD')
    .refine((v) => {
      const d = new Date(`${v}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }, 'businessDate is not a valid calendar date'),
});

/** 入参校验：返回规范化请求或错误。 */
export function validateRequest(
  raw: unknown,
): HandlerResult<CheckRunGetRequest> {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'invalid request',
        details: { issues: parsed.error.issues.map((i) => i.message) },
      },
    };
  }
  return { ok: true, data: parsed.data };
}

/** 业务层：编排校验 + 读取 + 租户一致性校验。 */
export async function getCheckRun(
  repo: CheckRunRepo,
  raw: unknown,
): Promise<HandlerResult<CheckRunGetResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) return validated;

  const { tenantId, runId, businessDate } = validated.data;

  let record: CheckRunRecord | null;
  try {
    record = await repo.findByTenantAndRun(tenantId, runId, businessDate);
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'failed to load check run',
        details: { cause: err instanceof Error ? err.message : String(err) },
      },
    };
  }

  if (!record) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'check run not found',
        details: { runId, businessDate },
      },
    };
  }

  // 防御性租户一致性校验（repo 已按 tenant 过滤，此处兜底）。
  if (record.tenantId !== tenantId) {
    return {
      ok: false,
      error: {
        code: 'TENANT_MISMATCH',
        message: 'check run does not belong to tenant',
        details: { runId },
      },
    };
  }

  return { ok: true, data: { run: record } };
}

/** handler 入口：供路由层调用。 */
export async function handler(
  repo: CheckRunRepo,
  raw: unknown,
): Promise<HandlerResult<CheckRunGetResponse>> {
  return getCheckRun(repo, raw);
}
