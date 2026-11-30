import { createHash } from 'node:crypto';

/**
 * production.submitReport
 *
 * 提交生产报工（submit report）。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但边界清晰，错误码显式。
 */

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type SubmitReportStatus = 'submitted' | 'duplicate';

export interface SubmitReportRequest {
  /** 报工单号（幂等键之一） */
  reportNo: string;
  /** 工单号 */
  workOrderNo: string;
  /** 工序编码 */
  operationCode: string;
  /** 报工数量（> 0） */
  quantity: number;
  /** 良品数量（>= 0 且 <= quantity） */
  goodQuantity: number;
  /** 报工人工号 */
  operatorId: string;
  /** 报工时间（ISO8601） */
  reportedAt: string;
  /** 幂等键（客户端生成，可选；缺省用 reportNo） */
  idempotencyKey?: string;
}

export interface SubmitReportResponse {
  reportNo: string;
  status: SubmitReportStatus;
  /** 服务端记录 id */
  recordId: string;
  /** 幂等键指纹 */
  idempotencyFingerprint: string;
  /** 是否命中幂等（重复提交） */
  idempotentHit: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'OUT_OF_RANGE'
  | 'INVALID_TIMESTAMP'
  | 'CONFLICT_IDEMPOTENCY'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

// ---------------------------------------------------------------------------
// Repo 层（数据访问抽象，内存实现，可替换为真实 DB）
// ---------------------------------------------------------------------------

export interface ReportRecord {
  recordId: string;
  reportNo: string;
  workOrderNo: string;
  operationCode: string;
  quantity: number;
  goodQuantity: number;
  operatorId: string;
  reportedAt: string;
  idempotencyFingerprint: string;
  createdAt: string;
}

export interface ReportRepo {
  findByIdempotencyFingerprint(fingerprint: string): Promise<ReportRecord | undefined>;
  insert(record: ReportRecord): Promise<void>;
}

export class InMemoryReportRepo implements ReportRepo {
  private readonly byFingerprint = new Map<string, ReportRecord>();

  async findByIdempotencyFingerprint(fingerprint: string): Promise<ReportRecord | undefined> {
    return this.byFingerprint.get(fingerprint);
  }

  async insert(record: ReportRecord): Promise<void> {
    if (this.byFingerprint.has(record.idempotencyFingerprint)) {
      throw new Error(`duplicate fingerprint: ${record.idempotencyFingerprint}`);
    }
    this.byFingerprint.set(record.idempotencyFingerprint, record);
  }
}

// ---------------------------------------------------------------------------
// 校验工具
// ---------------------------------------------------------------------------

const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function fingerprintOf(req: SubmitReportRequest): string {
  const key = req.idempotencyKey && req.idempotencyKey.trim().length > 0
    ? req.idempotencyKey.trim()
    : req.reportNo;
  return createHash('sha256')
    .update(`${key}|${req.reportNo}|${req.workOrderNo}|${req.operationCode}`)
    .digest('hex');
}

function recordIdOf(fingerprint: string): string {
  return `rpt_${fingerprint.slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Handler 层：入参校验 + 编排
// ---------------------------------------------------------------------------

export interface HandlerDeps {
  repo: ReportRepo;
  now?: () => Date;
}

export function validateRequest(input: unknown): Result<SubmitReportRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be a JSON object' },
    };
  }
  const raw = input as Record<string, unknown>;

  const requiredStrings: Array<keyof SubmitReportRequest> = [
    'reportNo',
    'workOrderNo',
    'operationCode',
    'operatorId',
    'reportedAt',
  ];
  for (const field of requiredStrings) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: {
          code: 'MISSING_FIELD',
          message: `field '${field}' is required and must be a non-empty string`,
          details: { field },
        },
      };
    }
  }

  if (!isFiniteNumber(raw['quantity'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "field 'quantity' must be a finite number",
        details: { field: 'quantity' },
      },
    };
  }
  if (!isFiniteNumber(raw['goodQuantity'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "field 'goodQuantity' must be a finite number",
        details: { field: 'goodQuantity' },
      },
    };
  }

  const quantity = raw['quantity'];
  const goodQuantity = raw['goodQuantity'];

  if (quantity <= 0) {
    return {
      ok: false,
      error: {
        code: 'OUT_OF_RANGE',
        message: "field 'quantity' must be > 0",
        details: { field: 'quantity', value: quantity },
      },
    };
  }
  if (goodQuantity < 0 || goodQuantity > quantity) {
    return {
      ok: false,
      error: {
        code: 'OUT_OF_RANGE',
        message: "field 'goodQuantity' must be within [0, quantity]",
        details: { field: 'goodQuantity', value: goodQuantity, quantity },
      },
    };
  }

  const reportedAt = raw['reportedAt'] as string;
  if (!ISO_8601_RE.test(reportedAt) || Number.isNaN(Date.parse(reportedAt))) {
    return {
      ok: false,
      error: {
        code: 'INVALID_TIMESTAMP',
        message: "field 'reportedAt' must be a valid ISO8601 timestamp",
        details: { field: 'reportedAt', value: reportedAt },
      },
    };
  }

  if (raw['idempotencyKey'] !== undefined && !isNonEmptyString(raw['idempotencyKey'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "field 'idempotencyKey' must be a non-empty string when provided",
        details: { field: 'idempotencyKey' },
      },
    };
  }

  const req: SubmitReportRequest = {
    reportNo: (raw['reportNo'] as string).trim(),
    workOrderNo: (raw['workOrderNo'] as string).trim(),
    operationCode: (raw['operationCode'] as string).trim(),
    quantity,
    goodQuantity,
    operatorId: (raw['operatorId'] as string).trim(),
    reportedAt,
  };
  if (raw['idempotencyKey'] !== undefined) {
    req.idempotencyKey = (raw['idempotencyKey'] as string).trim();
  }
  return { ok: true, value: req };
}

// ---------------------------------------------------------------------------
// Service 层：业务规则 + 幂等
// ---------------------------------------------------------------------------

export async function submitReportService(
  req: SubmitReportRequest,
  deps: HandlerDeps,
): Promise<Result<SubmitReportResponse>> {
  const fingerprint = fingerprintOf(req);

  const existing = await deps.repo.findByIdempotencyFingerprint(fingerprint);
  if (existing) {
    // 幂等命中：若关键业务字段不一致则视为冲突
    const sameBusiness =
      existing.reportNo === req.reportNo &&
      existing.workOrderNo === req.workOrderNo &&
      existing.operationCode === req.operationCode &&
      existing.quantity === req.quantity &&
      existing.goodQuantity === req.goodQuantity &&
      existing.operatorId === req.operatorId;
    if (!sameBusiness) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT_IDEMPOTENCY',
          message: 'idempotency key reused with different payload',
          details: { reportNo: req.reportNo, fingerprint },
        },
      };
    }
    return {
      ok: true,
      value: {
        reportNo: existing.reportNo,
        status: 'duplicate',
        recordId: existing.recordId,
        idempotencyFingerprint: fingerprint,
        idempotentHit: true,
      },
    };
  }

  const now = deps.now ? deps.now() : new Date();
  const record: ReportRecord = {
    recordId: recordIdOf(fingerprint),
    reportNo: req.reportNo,
    workOrderNo: req.workOrderNo,
    operationCode: req.operationCode,
    quantity: req.quantity,
    goodQuantity: req.goodQuantity,
    operatorId: req.operatorId,
    reportedAt: req.reportedAt,
    idempotencyFingerprint: fingerprint,
    createdAt: now.toISOString(),
  };

  try {
    await deps.repo.insert(record);
  } catch (err) {
    // 并发下唯一约束冲突：回查一次，按幂等处理
    const raced = await deps.repo.findByIdempotencyFingerprint(fingerprint);
    if (raced) {
      return {
        ok: true,
        value: {
          reportNo: raced.reportNo,
          status: 'duplicate',
          recordId: raced.recordId,
          idempotencyFingerprint: fingerprint,
          idempotentHit: true,
        },
      };
    }
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'failed to persist report',
        details: { reason: err instanceof Error ? err.message : String(err) },
      },
    };
  }

  return {
    ok: true,
    value: {
      reportNo: record.reportNo,
      status: 'submitted',
      recordId: record.recordId,
      idempotencyFingerprint: fingerprint,
      idempotentHit: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 入口
// ---------------------------------------------------------------------------

export async function handleSubmitReport(
  input: unknown,
  deps: HandlerDeps,
): Promise<Result<SubmitReportResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  return submitReportService(validated.value, deps);
}

export const apiId = 'production.submitReport' as const;
