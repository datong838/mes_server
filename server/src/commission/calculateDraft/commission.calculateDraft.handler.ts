import { randomUUID } from 'node:crypto';

export type CommissionRuleType = 'PERCENT' | 'FIXED' | 'TIERED';

export interface CommissionRule {
  ruleId: string;
  type: CommissionRuleType;
  /** PERCENT: 0..1 比例; FIXED: 每单位金额; TIERED: 不使用 */
  rate?: number;
  /** FIXED 时每单位金额 */
  amount?: number;
  /** TIERED 阶梯，按 minAmount 升序 */
  tiers?: Array<{ minAmount: number; rate: number }>;
}

export interface CalculateDraftRequest {
  requestId: string;
  tenantId: string;
  period: string;
  currency: string;
  lines: Array<{
    lineId: string;
    salespersonId: string;
    amount: number;
    quantity: number;
    rule: CommissionRule;
  }>;
}

export interface DraftLineResult {
  lineId: string;
  salespersonId: string;
  baseAmount: number;
  commissionAmount: number;
  appliedRuleId: string;
}

export interface CalculateDraftResponse {
  draftId: string;
  requestId: string;
  tenantId: string;
  period: string;
  currency: string;
  totalCommission: number;
  lines: DraftLineResult[];
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'VALIDATION_FAILED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

/** 幂等存储抽象（repo 层） */
export interface DraftRepo {
  findByIdempotencyKey(
    tenantId: string,
    requestId: string,
  ): Promise<CalculateDraftResponse | undefined>;
  save(
    tenantId: string,
    requestId: string,
    response: CalculateDraftResponse,
  ): Promise<void>;
}

/** 内存实现，供测试与本地运行使用 */
export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, CalculateDraftResponse>();

  private key(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    requestId: string,
  ): Promise<CalculateDraftResponse | undefined> {
    return this.store.get(this.key(tenantId, requestId));
  }

  async save(
    tenantId: string,
    requestId: string,
    response: CalculateDraftResponse,
  ): Promise<void> {
    this.store.set(this.key(tenantId, requestId), response);
  }
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function validateRule(rule: unknown, path: string): string | undefined {
  if (typeof rule !== 'object' || rule === null) {
    return `${path} must be an object`;
  }
  const r = rule as Record<string, unknown>;
  if (!isNonEmptyString(r.ruleId)) {
    return `${path}.ruleId must be a non-empty string`;
  }
  const type = r.type;
  if (type !== 'PERCENT' && type !== 'FIXED' && type !== 'TIERED') {
    return `${path}.type must be PERCENT | FIXED | TIERED`;
  }
  if (type === 'PERCENT') {
    if (!isFiniteNumber(r.rate) || r.rate < 0 || r.rate > 1) {
      return `${path}.rate must be a number in [0,1]`;
    }
  }
  if (type === 'FIXED') {
    if (!isFiniteNumber(r.amount) || r.amount < 0) {
      return `${path}.amount must be a non-negative number`;
    }
  }
  if (type === 'TIERED') {
    if (!Array.isArray(r.tiers) || r.tiers.length === 0) {
      return `${path}.tiers must be a non-empty array`;
    }
    let prev = -Infinity;
    for (let i = 0; i < r.tiers.length; i += 1) {
      const t = r.tiers[i] as Record<string, unknown>;
      if (typeof t !== 'object' || t === null) {
        return `${path}.tiers[${i}] must be an object`;
      }
      if (!isFiniteNumber(t.minAmount) || t.minAmount < 0) {
        return `${path}.tiers[${i}].minAmount must be a non-negative number`;
      }
      if (!isFiniteNumber(t.rate) || t.rate < 0 || t.rate > 1) {
        return `${path}.tiers[${i}].rate must be a number in [0,1]`;
      }
      if (t.minAmount <= prev) {
        return `${path}.tiers must be sorted ascending by minAmount`;
      }
      prev = t.minAmount;
    }
  }
  return undefined;
}

/** handler 层：入参校验 + 编排 */
export function validateRequest(
  input: unknown,
): HandlerResult<CalculateDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const body = input as Record<string, unknown>;
  if (!isNonEmptyString(body.requestId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'requestId is required' },
    };
  }
  if (!isNonEmptyString(body.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' },
    };
  }
  if (!isNonEmptyString(body.period) || !PERIOD_RE.test(body.period)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'period must match YYYY-MM' },
    };
  }
  if (!isNonEmptyString(body.currency) || !CURRENCY_RE.test(body.currency)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'currency must be ISO-4217 (3 uppercase letters)' },
    };
  }
  if (!Array.isArray(body.lines) || body.lines.length === 0) {
    return {
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: 'lines must be a non-empty array' },
    };
  }
  const seen = new Set<string>();
  const lines: CalculateDraftRequest['lines'] = [];
  for (let i = 0; i < body.lines.length; i += 1) {
    const raw = body.lines[i];
    if (typeof raw !== 'object' || raw === null) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `lines[${i}] must be an object` },
      };
    }
    const l = raw as Record<string, unknown>;
    if (!isNonEmptyString(l.lineId)) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `lines[${i}].lineId is required` },
      };
    }
    if (seen.has(l.lineId)) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `duplicate lineId: ${l.lineId}` },
      };
    }
    seen.add(l.lineId);
    if (!isNonEmptyString(l.salespersonId)) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `lines[${i}].salespersonId is required` },
      };
    }
    if (!isFiniteNumber(l.amount) || l.amount < 0) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `lines[${i}].amount must be a non-negative number` },
      };
    }
    if (!isFiniteNumber(l.quantity) || l.quantity < 0) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `lines[${i}].quantity must be a non-negative number` },
      };
    }
    const ruleErr = validateRule(l.rule, `lines[${i}].rule`);
    if (ruleErr) {
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: ruleErr } };
    }
    lines.push({
      lineId: l.lineId,
      salespersonId: l.salespersonId,
      amount: l.amount,
      quantity: l.quantity,
      rule: l.rule as CommissionRule,
    });
  }
  return {
    ok: true,
    value: {
      requestId: body.requestId,
      tenantId: body.tenantId,
      period: body.period,
      currency: body.currency,
      lines,
    },
  };
}

/** service 层：佣金计算 */
export function computeCommission(
  baseAmount: number,
  quantity: number,
  rule: CommissionRule,
): number {
  switch (rule.type) {
    case 'PERCENT': {
      const rate = rule.rate ?? 0;
      return round2(baseAmount * rate);
    }
    case 'FIXED': {
      const amount = rule.amount ?? 0;
      return round2(quantity * amount);
    }
    case 'TIERED': {
      const tiers = rule.tiers ?? [];
      let rate = 0;
      for (const t of tiers) {
        if (baseAmount >= t.minAmount) {
          rate = t.rate;
        } else {
          break;
        }
      }
      return round2(baseAmount * rate);
    }
    default:
      return 0;
  }
}

/** service 层：生成草稿 */
export function buildDraft(req: CalculateDraftRequest): CalculateDraftResponse {
  const lines: DraftLineResult[] = req.lines.map((l) => ({
    lineId: l.lineId,
    salespersonId: l.salespersonId,
    baseAmount: round2(l.amount),
    commissionAmount: computeCommission(l.amount, l.quantity, l.rule),
    appliedRuleId: l.rule.ruleId,
  }));
  const totalCommission = round2(
    lines.reduce((acc, l) => acc + l.commissionAmount, 0),
  );
  return {
    draftId: randomUUID(),
    requestId: req.requestId,
    tenantId: req.tenantId,
    period: req.period,
    currency: req.currency,
    totalCommission,
    lines,
    idempotentReplay: false,
  };
}

/** handler 入口：校验 -> 幂等检查 -> 计算 -> 落库 */
export async function handleCalculateDraft(
  input: unknown,
  repo: DraftRepo,
): Promise<HandlerResult<CalculateDraftResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  try {
    const existing = await repo.findByIdempotencyKey(req.tenantId, req.requestId);
    if (existing) {
      return { ok: true, value: { ...existing, idempotentReplay: true } };
    }
    const draft = buildDraft(req);
    await repo.save(req.tenantId, req.requestId, draft);
    return { ok: true, value: draft };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'unexpected error',
      },
    };
  }
}
