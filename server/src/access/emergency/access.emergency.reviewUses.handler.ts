import { createHash, randomUUID } from 'node:crypto';

/**
 * API: access.emergency.reviewUses (module M-access, domain access)
 *
 * 紧急授权使用情况复核（emergency grant usage review）。
 * handler 内包含三层职责：
 *  - 入参校验（对齐已冻结的 request JSON Schema：required / const / enum / format / pattern / additionalProperties=false）
 *  - 业务编排（幂等重放、重复复核拦截、回执与复核结论生成）
 *  - 数据访问（内存仓储，可注入替换）
 *
 * 权限影响：authorityEffect 恒为 'none'（复核不改变任何授权）。
 */

export const API_ID = 'access.emergency.reviewUses' as const;
export const SCHEMA_VERSION = 'u21-authority-lifecycle.design.1' as const;

export type ReviewConclusion = 'satisfactory' | 'issue' | 'incomplete';

export type ReviewUsesErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DUPLICATE_REVIEW'
  | 'INTERNAL';

/** document.ref / observed / authority 等 $ref 结构按不透明 JSON 对象处理（其内部结构由上游契约校验）。 */
export type DocumentRef = Readonly<Record<string, unknown>>;

export interface ReviewUsesRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: DocumentRef;
  readonly grantId: string;
  readonly reviewer: DocumentRef;
  readonly reviewNo: string;
  readonly reviewedUntil: string;
  readonly conclusion: ReviewConclusion;
  readonly useManifest: DocumentRef;
  readonly report: DocumentRef;
  readonly authority: DocumentRef;
}

export interface ReviewUsesResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly completedAt: string;
  readonly result: {
    readonly reviewId: string;
    readonly conclusion: ReviewConclusion;
    readonly followup: DocumentRef;
    readonly authorityEffect: 'none';
  };
}

export interface ValidationIssue {
  readonly path: string;
  readonly rule: string;
}

export interface ReviewUsesSuccess {
  readonly ok: true;
  readonly status: 200;
  readonly body: ReviewUsesResponse;
}

export interface ReviewUsesFailure {
  readonly ok: false;
  readonly status: 400 | 409 | 500;
  readonly error: {
    readonly code: ReviewUsesErrorCode;
    readonly message: string;
    readonly details?: readonly ValidationIssue[];
  };
}

export type ReviewUsesResult = ReviewUsesSuccess | ReviewUsesFailure;

/* ------------------------------------------------------------------ */
/* 数据访问层（repo）                                                  */
/* ------------------------------------------------------------------ */

export interface StoredReviewUsesOutcome {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly grantId: string;
  readonly reviewNo: string;
  readonly response: ReviewUsesResponse;
}

export interface ReviewUsesRepo {
  findByIdempotencyKey(idempotencyKey: string): StoredReviewUsesOutcome | undefined;
  findByReview(grantId: string, reviewNo: string): StoredReviewUsesOutcome | undefined;
  save(outcome: StoredReviewUsesOutcome): void;
}

export function createInMemoryReviewUsesRepo(): ReviewUsesRepo {
  const byIdempotencyKey = new Map<string, StoredReviewUsesOutcome>();
  const byReview = new Map<string, StoredReviewUsesOutcome>();

  return {
    findByIdempotencyKey(idempotencyKey: string): StoredReviewUsesOutcome | undefined {
      return byIdempotencyKey.get(idempotencyKey);
    },
    findByReview(grantId: string, reviewNo: string): StoredReviewUsesOutcome | undefined {
      return byReview.get(`${grantId}#${reviewNo}`);
    },
    save(outcome: StoredReviewUsesOutcome): void {
      byIdempotencyKey.set(outcome.idempotencyKey, outcome);
      byReview.set(`${outcome.grantId}#${outcome.reviewNo}`, outcome);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

const ALLOWED_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'grantId',
  'reviewer',
  'reviewNo',
  'reviewedUntil',
  'conclusion',
  'useManifest',
  'report',
  'authority',
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REVIEW_NO_RE = /^[1-9][0-9]{0,18}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConclusion(value: string): value is ReviewConclusion {
  return value === 'satisfactory' || value === 'issue' || value === 'incomplete';
}

function isCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function isDateTimeWithOffset(value: string): boolean {
  if (!DATE_TIME_RE.test(value)) {
    return false;
  }
  if (!isCalendarDate(value.slice(0, 10))) {
    return false;
  }
  const hours = Number(value.slice(11, 13));
  const minutes = Number(value.slice(14, 16));
  const seconds = Number(value.slice(17, 19));
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return false;
  }
  const offset = value.endsWith('Z') ? 'Z' : value.slice(-6);
  if (offset !== 'Z') {
    const sign = offset.slice(0, 1);
    const offsetHours = Number(offset.slice(1, 3));
    const offsetMinutes = Number(offset.slice(4, 6));
    if (sign !== '+' && sign !== '-') {
      return false;
    }
    if (offsetHours > 23 || offsetMinutes > 59) {
      return false;
    }
  }
  return !Number.isNaN(Date.parse(value));
}

function readString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  check?: (value: string) => string | undefined,
): string {
  const raw = source[key];
  if (typeof raw !== 'string') {
    issues.push({ path, rule: 'must be a string' });
    return '';
  }
  if (check !== undefined) {
    const problem = check(raw);
    if (problem !== undefined) {
      issues.push({ path, rule: problem });
      return '';
    }
  }
  return raw;
}

function readDocumentRef(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
): DocumentRef {
  const raw = source[key];
  if (!isPlainObject(raw)) {
    issues.push({ path, rule: 'must be a JSON object (urn:mrpmes:auth416 document reference)' });
    return {};
  }
  return raw;
}

type ValidationOutcome =
  | { readonly ok: true; readonly value: ReviewUsesRequest }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

function validateRequest(rawInput: unknown): ValidationOutcome {
  if (!isPlainObject(rawInput)) {
    return { ok: false, issues: [{ path: '$', rule: 'must be a JSON object' }] };
  }

  const issues: ValidationIssue[] = [];

  for (const key of Object.keys(rawInput)) {
    if (!ALLOWED_KEYS.includes(key)) {
      issues.push({ path: `$.${key}`, rule: 'additional property is not allowed' });
    }
  }

  const schemaVersion = readString(rawInput, 'schemaVersion', '$.schemaVersion', issues, (value) =>
    value === SCHEMA_VERSION ? undefined : `must equal "${SCHEMA_VERSION}"`,
  );

  const idempotencyKey = readString(rawInput, 'idempotencyKey', '$.idempotencyKey', issues, (value) =>
    value.length >= 1 && value.length <= 128
      ? undefined
      : 'length must be between 1 and 128 characters',
  );

  const businessDate = readString(rawInput, 'businessDate', '$.businessDate', issues, (value) =>
    isCalendarDate(value) ? undefined : 'must be a valid RFC 3339 full-date (YYYY-MM-DD)',
  );

  const reason = readString(rawInput, 'reason', '$.reason', issues, (value) =>
    value.length >= 1 && value.length <= 2000
      ? undefined
      : 'length must be between 1 and 2000 characters',
  );

  const sourceContext = readDocumentRef(rawInput, 'sourceContext', '$.sourceContext', issues);

  const grantId = readString(rawInput, 'grantId', '$.grantId', issues, (value) =>
    UUID_RE.test(value) ? undefined : 'must be a UUID',
  );

  const reviewer = readDocumentRef(rawInput, 'reviewer', '$.reviewer', issues);

  const reviewNo = readString(rawInput, 'reviewNo', '$.reviewNo', issues, (value) =>
    REVIEW_NO_RE.test(value) ? undefined : 'must match ^[1-9][0-9]{0,18}$',
  );

  const reviewedUntil = readString(rawInput, 'reviewedUntil', '$.reviewedUntil', issues, (value) =>
    isDateTimeWithOffset(value) ? undefined : 'must be an RFC 3339 date-time with UTC offset',
  );

  const conclusionValue = readString(rawInput, 'conclusion', '$.conclusion', issues, (value) =>
    isConclusion(value) ? undefined : 'must be one of "satisfactory" | "issue" | "incomplete"',
  );
  const conclusion: ReviewConclusion = isConclusion(conclusionValue) ? conclusionValue : 'satisfactory';

  const useManifest = readDocumentRef(rawInput, 'useManifest', '$.useManifest', issues);
  const report = readDocumentRef(rawInput, 'report', '$.report', issues);
  const authority = readDocumentRef(rawInput, 'authority', '$.authority', issues);

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      sourceContext,
      grantId,
      reviewer,
      reviewNo,
      reviewedUntil,
      conclusion,
      useManifest,
      report,
      authority,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 幂等指纹                                                            */
/* ------------------------------------------------------------------ */

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => canonicalize(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

function fingerprintOf(request: ReviewUsesRequest): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(request)), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ */
/* 业务编排 + handler                                                  */
/* ------------------------------------------------------------------ */

export interface ReviewUsesDeps {
  readonly repo?: ReviewUsesRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export function createReviewUsesHandler(
  deps: ReviewUsesDeps = {},
): (rawInput: unknown) => ReviewUsesResult {
  const repo = deps.repo ?? createInMemoryReviewUsesRepo();
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  return function handleReviewUses(rawInput: unknown): ReviewUsesResult {
    try {
      const validation = validateRequest(rawInput);
      if (!validation.ok) {
        return {
          ok: false,
          status: 400,
          error: {
            code: 'INVALID_ARGUMENT',
            message: 'request payload failed schema validation',
            details: validation.issues,
          },
        };
      }

      const request = validation.value;
      const fingerprint = fingerprintOf(request);

      const replay = repo.findByIdempotencyKey(request.idempotencyKey);
      if (replay !== undefined) {
        if (replay.fingerprint === fingerprint) {
          return { ok: true, status: 200, body: replay.response };
        }
        return {
          ok: false,
          status: 409,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
          },
        };
      }

      const duplicate = repo.findByReview(request.grantId, request.reviewNo);
      if (duplicate !== undefined) {
        return {
          ok: false,
          status: 409,
          error: {
            code: 'DUPLICATE_REVIEW',
            message: `grant ${request.grantId} already reviewed under reviewNo ${request.reviewNo}`,
          },
        };
      }

      const completedAt = now().toISOString();
      const response: ReviewUsesResponse = {
        schemaVersion: SCHEMA_VERSION,
        receiptId: newId(),
        completedAt,
        result: {
          reviewId: newId(),
          conclusion: request.conclusion,
          // 跟进单据引用：以本次复核提交的报告 document.ref 作为后续跟踪依据（结构由上游 document.ref 契约保证）。
          followup: { ...request.report },
          authorityEffect: 'none',
        },
      };

      repo.save({
        idempotencyKey: request.idempotencyKey,
        fingerprint,
        grantId: request.grantId,
        reviewNo: request.reviewNo,
        response,
      });

      return { ok: true, status: 200, body: response };
    } catch (error) {
      return {
        ok: false,
        status: 500,
        error: {
          code: 'INTERNAL',
          message:
            error instanceof Error
              ? error.message
              : 'unexpected failure while reviewing emergency grant uses',
        },
      };
    }
  };
}

export const handleReviewUses: (rawInput: unknown) => ReviewUsesResult = createReviewUsesHandler();

export default handleReviewUses;
