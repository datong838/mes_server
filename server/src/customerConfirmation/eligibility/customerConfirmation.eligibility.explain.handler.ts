import { randomUUID } from 'node:crypto';

/**
 * customerConfirmation.eligibility.explain
 *
 * 解释某客户/订单在客户确认（customer confirmation）流程中的资格判定结果。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但保持职责边界清晰，并给出明确错误码。
 */

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type EligibilityStatus = 'ELIGIBLE' | 'INELIGIBLE' | 'PENDING';

export interface EligibilityRule {
  ruleId: string;
  description: string;
  passed: boolean;
  /** 规则未通过时的原因码 */
  reasonCode?: string;
  /** 规则未通过时的补充说明 */
  detail?: string;
}

export interface EligibilityRecord {
  customerId: string;
  orderId: string;
  status: EligibilityStatus;
  rules: EligibilityRule[];
  evaluatedAt: string;
}

export interface ExplainRequest {
  customerId: string;
  orderId: string;
  /** 幂等键，重复提交返回同一结果 */
  requestId?: string;
}

export interface ExplainResponse {
  customerId: string;
  orderId: string;
  status: EligibilityStatus;
  eligible: boolean;
  rules: EligibilityRule[];
  failedRules: EligibilityRule[];
  summary: string;
  evaluatedAt: string;
  requestId: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

// ---------------------------------------------------------------------------
// 类型守卫（入参泛型化，避免收窄失败）
// ---------------------------------------------------------------------------

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

// ---------------------------------------------------------------------------
// Repo 层
// ---------------------------------------------------------------------------

export interface EligibilityRepo {
  findByCustomerAndOrder(
    customerId: string,
    orderId: string,
  ): Promise<EligibilityRecord | null>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ExplainResponse | null>;
  set(key: string, value: ExplainResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: EligibilityRepo;
  idempotency: IdempotencyStore;
  newId?: () => string;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// Service 层
// ---------------------------------------------------------------------------

function buildSummary(status: EligibilityStatus, failed: EligibilityRule[]): string {
  if (status === 'ELIGIBLE') {
    return '客户确认资格校验通过';
  }
  if (status === 'PENDING') {
    return '客户确认资格校验待定，存在未完成规则';
  }
  const codes = failed.map((r) => r.reasonCode ?? r.ruleId).join(',');
  return `客户确认资格校验未通过，失败规则: ${codes}`;
}

export function explainEligibility(
  record: EligibilityRecord,
  requestId: string,
): ExplainResponse {
  const failedRules = record.rules.filter((r) => !r.passed);
  const eligible = record.status === 'ELIGIBLE' && failedRules.length === 0;
  return {
    customerId: record.customerId,
    orderId: record.orderId,
    status: record.status,
    eligible,
    rules: record.rules,
    failedRules,
    summary: buildSummary(record.status, failedRules),
    evaluatedAt: record.evaluatedAt,
    requestId,
  };
}

// ---------------------------------------------------------------------------
// Handler 层
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ExplainRequest> {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: '请求体必须为对象' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.customerId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'customerId 必须为非空字符串',
        details: { field: 'customerId' },
      },
    };
  }
  if (!isNonEmptyString(raw.orderId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'orderId 必须为非空字符串',
        details: { field: 'orderId' },
      },
    };
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'requestId 若提供必须为非空字符串',
        details: { field: 'requestId' },
      },
    };
  }
  const req: ExplainRequest = {
    customerId: raw.customerId,
    orderId: raw.orderId,
  };
  if (isNonEmptyString(raw.requestId)) {
    req.requestId = raw.requestId;
  }
  return { ok: true, value: req };
}

function idempotencyKey(req: ExplainRequest): string {
  return `customerConfirmation.eligibility.explain:${req.customerId}:${req.orderId}:${req.requestId ?? ''}`;
}

export async function handleExplain(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ExplainResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const newId = deps.newId ?? randomUUID;
  const requestId = req.requestId ?? newId();

  try {
    const key = idempotencyKey({ ...req, requestId });
    const cached = await deps.idempotency.get(key);
    if (cached !== null) {
      return { ok: true, value: cached };
    }

    const record = await deps.repo.findByCustomerAndOrder(
      req.customerId,
      req.orderId,
    );
    if (record === null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: '未找到客户确认资格记录',
          details: { customerId: req.customerId, orderId: req.orderId },
        },
      };
    }

    const response = explainEligibility(record, requestId);
    await deps.idempotency.set(key, response);
    return { ok: true, value: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: { code: 'INTERNAL', message: `资格解释失败: ${message}` },
    };
  }
}
