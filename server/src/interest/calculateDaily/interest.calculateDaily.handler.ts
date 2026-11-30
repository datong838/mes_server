import { createHash } from 'node:crypto';

/**
 * interest.calculateDaily
 *
 * 模块: M-interest / 域: interest
 * 职责: 按日计算利息（单账户单日），支持幂等提交。
 *
 * 分层:
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务计算（日利率、计息天数、利息金额）
 *  - repo:    数据访问（内存实现，接口可替换为真实 DB）
 */

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface CalculateDailyRequest {
  /** 账户 ID */
  accountId: string;
  /** 计息日期 YYYY-MM-DD */
  bizDate: string;
  /** 本金（分），非负整数 */
  principalCents: number;
  /** 年化利率（基点，1bp = 0.01%），非负整数 */
  annualRateBps: number;
  /** 幂等键，客户端生成，非空 */
  idempotencyKey: string;
}

export interface CalculateDailyResponse {
  /** 幂等键回显 */
  idempotencyKey: string;
  /** 账户 ID */
  accountId: string;
  /** 计息日期 */
  bizDate: string;
  /** 本金（分） */
  principalCents: number;
  /** 年化利率（基点） */
  annualRateBps: number;
  /** 日利率（小数，保留 12 位） */
  dailyRate: number;
  /** 计息天数 */
  days: number;
  /** 利息金额（分，四舍五入） */
  interestCents: number;
  /** 是否命中幂等缓存（重复提交） */
  replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

// ---------------------------------------------------------------------------
// repo 层（内存实现，可替换为真实 DB）
// ---------------------------------------------------------------------------

export interface DailyInterestRecord {
  idempotencyKey: string;
  accountId: string;
  bizDate: string;
  principalCents: number;
  annualRateBps: number;
  dailyRate: number;
  days: number;
  interestCents: number;
  createdAt: string;
}

export interface DailyInterestRepo {
  findByIdempotencyKey(key: string): DailyInterestRecord | undefined;
  insert(record: DailyInterestRecord): void;
}

export class InMemoryDailyInterestRepo implements DailyInterestRepo {
  private readonly store = new Map<string, DailyInterestRecord>();

  findByIdempotencyKey(key: string): DailyInterestRecord | undefined {
    return this.store.get(key);
  }

  insert(record: DailyInterestRecord): void {
    if (this.store.has(record.idempotencyKey)) {
      throw new Error(`duplicate idempotencyKey: ${record.idempotencyKey}`);
    }
    this.store.set(record.idempotencyKey, record);
  }
}

// ---------------------------------------------------------------------------
// service 层（业务计算）
// ---------------------------------------------------------------------------

const BPS_DENOMINATOR = 10_000;
const DAYS_PER_YEAR = 365;
const DAILY_RATE_PRECISION = 1e12;

export interface DailyInterestComputation {
  dailyRate: number;
  days: number;
  interestCents: number;
}

/**
 * 计算单日利息。
 * 日利率 = 年化利率(bps) / 10000 / 365
 * 利息(分) = round(本金(分) * 日利率)
 */
export function computeDailyInterest(
  principalCents: number,
  annualRateBps: number,
): DailyInterestComputation {
  const dailyRateRaw =
    annualRateBps / BPS_DENOMINATOR / DAYS_PER_YEAR;
  const dailyRate =
    Math.round(dailyRateRaw * DAILY_RATE_PRECISION) / DAILY_RATE_PRECISION;
  const days = 1;
  const interestCents = Math.round(principalCents * dailyRate);
  return { dailyRate, days, interestCents };
}

// ---------------------------------------------------------------------------
// handler 层（校验 + 编排）
// ---------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isValidDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const [y, m, d] = v.split('-').map((s) => Number.parseInt(s, 10));
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function validateRequest(
  input: unknown,
): HandlerResult<CalculateDailyRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.accountId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'accountId must be a non-empty string',
        details: { field: 'accountId' },
      },
    };
  }
  if (!isNonEmptyString(raw.bizDate) || !isValidDate(raw.bizDate)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'bizDate must be a valid YYYY-MM-DD date',
        details: { field: 'bizDate' },
      },
    };
  }
  if (!isNonNegativeInteger(raw.principalCents)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'principalCents must be a non-negative integer',
        details: { field: 'principalCents' },
      },
    };
  }
  if (!isNonNegativeInteger(raw.annualRateBps)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'annualRateBps must be a non-negative integer',
        details: { field: 'annualRateBps' },
      },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  return {
    ok: true,
    data: {
      accountId: raw.accountId,
      bizDate: raw.bizDate,
      principalCents: raw.principalCents,
      annualRateBps: raw.annualRateBps,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

function fingerprint(req: CalculateDailyRequest): string {
  return createHash('sha256')
    .update(
      [
        req.accountId,
        req.bizDate,
        String(req.principalCents),
        String(req.annualRateBps),
      ].join('|'),
    )
    .digest('hex');
}

export interface HandlerDeps {
  repo: DailyInterestRepo;
  now?: () => Date;
}

export function createCalculateDailyHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());

  return function handle(
    input: unknown,
  ): HandlerResult<CalculateDailyResponse> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;

    try {
      const existing = deps.repo.findByIdempotencyKey(req.idempotencyKey);
      if (existing) {
        const samePayload =
          existing.accountId === req.accountId &&
          existing.bizDate === req.bizDate &&
          existing.principalCents === req.principalCents &&
          existing.annualRateBps === req.annualRateBps;
        if (!samePayload) {
          return {
            ok: false,
            error: {
              code: 'DUPLICATE_CONFLICT',
              message:
                'idempotencyKey already used with different payload',
              details: {
                idempotencyKey: req.idempotencyKey,
                existingFingerprint: fingerprint({
                  accountId: existing.accountId,
                  bizDate: existing.bizDate,
                  principalCents: existing.principalCents,
                  annualRateBps: existing.annualRateBps,
                  idempotencyKey: existing.idempotencyKey,
                }),
                incomingFingerprint: fingerprint(req),
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            idempotencyKey: existing.idempotencyKey,
            accountId: existing.accountId,
            bizDate: existing.bizDate,
            principalCents: existing.principalCents,
            annualRateBps: existing.annualRateBps,
            dailyRate: existing.dailyRate,
            days: existing.days,
            interestCents: existing.interestCents,
            replayed: true,
          },
        };
      }

      const computed = computeDailyInterest(
        req.principalCents,
        req.annualRateBps,
      );
      const record: DailyInterestRecord = {
        idempotencyKey: req.idempotencyKey,
        accountId: req.accountId,
        bizDate: req.bizDate,
        principalCents: req.principalCents,
        annualRateBps: req.annualRateBps,
        dailyRate: computed.dailyRate,
        days: computed.days,
        interestCents: computed.interestCents,
        createdAt: now().toISOString(),
      };
      deps.repo.insert(record);

      return {
        ok: true,
        data: {
          idempotencyKey: record.idempotencyKey,
          accountId: record.accountId,
          bizDate: record.bizDate,
          principalCents: record.principalCents,
          annualRateBps: record.annualRateBps,
          dailyRate: record.dailyRate,
          days: record.days,
          interestCents: record.interestCents,
          replayed: false,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unknown error',
        },
      };
    }
  };
}

export const calculateDailyHandler = createCalculateDailyHandler({
  repo: new InMemoryDailyInterestRepo(),
});
