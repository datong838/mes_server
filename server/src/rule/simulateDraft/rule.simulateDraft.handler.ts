import { createHash, randomUUID } from 'node:crypto';

/** 命令码（契约冻结值）。 */
export const COMMAND_CODE = 'rule.simulateDraft' as const;
/** 请求契约版本（契约冻结值）。 */
export const SCHEMA_VERSION = 'u21-native-rule-lifecycle.2' as const;
/** 回执 resultKind（契约冻结值）。 */
export const RESULT_KIND = 'native_simulateDraft_completed' as const;
/** 回执 completedAt 的微秒精度格式（契约冻结值）。 */
export const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const MAX_REASON_LENGTH = 2000;

const BIGINT_MAX = 9223372036854775807n;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** 本命令对外暴露的错误码。 */
export type SimulateDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SCHEMA_VERSION_MISMATCH'
  | 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'
  | 'RULE_REVISION_NOT_FOUND'
  | 'VERSION_CONFLICT';

/** 领域错误：携带稳定错误码与 HTTP 状态，供上层传输层映射。 */
export class RuleSimulateDraftError extends Error {
  readonly code: SimulateDraftErrorCode;
  readonly httpStatus: number;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: SimulateDraftErrorCode,
    message: string,
    httpStatus: number,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'RuleSimulateDraftError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export type RuleRevisionStatus = 'draft' | 'published' | 'archived';

/** CAS 引用：id + 期望版本（BIGINT 十进制字符串，绝不走 JS number）。 */
export interface CasRef {
  readonly id: string;
  readonly expectedVersion: string;
}

/** 已归一化的 payload；未在契约片段中列全的字段收进 extras，参与幂等摘要。 */
export interface RuleSimulateDraftPayload {
  readonly ruleRevision: CasRef;
  readonly ruleControl: CasRef;
  readonly contentDigest: string;
  readonly scopeDigest: string;
  readonly evaluationKind: 'simulation';
  readonly evaluationPolicyRevision: CasRef;
  readonly extras: Readonly<Record<string, unknown>>;
}

/** 已归一化并校验通过的请求。 */
export interface RuleSimulateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: RuleSimulateDraftPayload;
}

export type AffectedObjectType =
  | 'business_rule_revision'
  | 'rule_revision_control'
  | 'approval_instance'
  | 'approval_step'
  | 'rule_approval_binding'
  | 'business_rule_binding';

export interface AffectedObject {
  readonly objectType: AffectedObjectType;
  readonly objectId: string;
  readonly revisionRef: { readonly kind: 'cas'; readonly committedVersion: string };
}

export interface SimulateDraftReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly completedAt: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface RuleSimulateDraftResponse {
  readonly status: 'completed';
  readonly receipt: SimulateDraftReceipt;
  readonly result: {
    readonly ruleRevision: {
      readonly id: string;
      readonly rowVersion: string;
      readonly status: RuleRevisionStatus;
    };
  };
}

/** repo 侧记录（仿真不落库、不改版本，只读取当前版本做 CAS 校验）。 */
export interface RuleRevisionRecord {
  readonly id: string;
  readonly rowVersion: string;
  readonly status: RuleRevisionStatus;
}

/** 幂等记录：同一 idempotencyKey 只允许同一份请求摘要。 */
export interface IdempotencyRecord {
  readonly requestDigest: string;
  readonly response: RuleSimulateDraftResponse;
}

/**
 * 存储端口（M3 a-02，2026-11-29）。
 *
 * 原来是两个裸 `Map`：`deps.ruleRevisions.get(...)` 同步调用，没有任何注入点，
 * PG 化必须改 handler 本身。抽成异步端口后：生产注入通用 adapter，测试仍用内存实现。
 * 语义未变：只读规则修订、按幂等键去重、同键不同摘要报 409。
 */
export interface RuleRevisionPort {
  get(id: string): Promise<RuleRevisionRecord | undefined>;
  /** 夹具用：预置一条修订（不是 repo 语义，不参与生产路径）。 */
  seed(id: string, record: RuleRevisionRecord): void;
}

export interface IdempotencyPort {
  get(key: string): Promise<IdempotencyRecord | undefined>;
  set(key: string, record: IdempotencyRecord): Promise<void>;
  readonly size: number;
  clear(): void;
}

export interface SimulateDraftDeps {
  readonly ruleRevisions: RuleRevisionPort;
  readonly idempotency: IdempotencyPort;
  readonly now: () => Date;
  readonly newId: () => string;
}

export class InMemoryRuleRevisions implements RuleRevisionPort {
  private readonly rows = new Map<string, RuleRevisionRecord>();
  async get(id: string): Promise<RuleRevisionRecord | undefined> {
    return this.rows.get(id);
  }
  seed(id: string, record: RuleRevisionRecord): void {
    this.rows.set(id, record);
  }
}

export class InMemoryIdempotency implements IdempotencyPort {
  private readonly rows = new Map<string, IdempotencyRecord>();
  async get(key: string): Promise<IdempotencyRecord | undefined> {
    return this.rows.get(key);
  }
  async set(key: string, record: IdempotencyRecord): Promise<void> {
    this.rows.set(key, record);
  }
  get size(): number {
    return this.rows.size;
  }
  clear(): void {
    this.rows.clear();
  }
}

/** 进程内默认依赖（repo 用 Map 模拟，测试可注入时钟与 id 生成器）。 */
export function createInMemoryDeps(
  overrides: Partial<Pick<SimulateDraftDeps, 'now' | 'newId'>> = {},
): SimulateDraftDeps {
  return {
    ruleRevisions: new InMemoryRuleRevisions(),
    idempotency: new InMemoryIdempotency(),
    now: overrides.now ?? ((): Date => new Date()),
    newId: overrides.newId ?? ((): string => randomUUID()),
  };
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function isBigintString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length > 19) return false;
  if (!BIGINT_RE.test(value)) return false;
  return BigInt(value) <= BIGINT_MAX;
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const matched = DATE_RE.exec(value);
  if (matched === null) return false;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function invalid(message: string, details: Readonly<Record<string, unknown>> = {}): RuleSimulateDraftError {
  return new RuleSimulateDraftError('INVALID_ARGUMENT', message, 400, details);
}

const CAS_REF_KEYS = new Set(['id', 'expectedVersion']);
const PAYLOAD_KEYS = new Set([
  'ruleRevision',
  'ruleControl',
  'contentDigest',
  'scopeDigest',
  'evaluationKind',
  'evaluationPolicyRevision',
]);
const REQUEST_KEYS = new Set(['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload']);

function parseCasRef(value: unknown, path: string): CasRef {
  if (!isPlainObject(value)) {
    throw invalid(`${path} must be an object`, { path });
  }
  for (const key of Object.keys(value)) {
    if (!CAS_REF_KEYS.has(key)) {
      throw invalid(`${path} has unexpected property "${key}"`, { path, property: key });
    }
  }
  if (!isUuid(value.id)) {
    throw invalid(`${path}.id must be a uuid`, { path: `${path}.id` });
  }
  if (!isBigintString(value.expectedVersion)) {
    throw invalid(`${path}.expectedVersion must be a canonical positive BIGINT decimal string`, {
      path: `${path}.expectedVersion`,
    });
  }
  return { id: value.id.toLowerCase(), expectedVersion: value.expectedVersion };
}

function parsePayload(value: unknown): RuleSimulateDraftPayload {
  if (!isPlainObject(value)) {
    throw invalid('payload must be an object', { path: 'payload' });
  }
  const ruleRevision = parseCasRef(value.ruleRevision, 'payload.ruleRevision');
  const ruleControl = parseCasRef(value.ruleControl, 'payload.ruleControl');
  const evaluationPolicyRevision = parseCasRef(
    value.evaluationPolicyRevision,
    'payload.evaluationPolicyRevision',
  );
  if (!isSha256Hex(value.contentDigest)) {
    throw invalid('payload.contentDigest must be 64 lowercase hex chars', {
      path: 'payload.contentDigest',
    });
  }
  if (!isSha256Hex(value.scopeDigest)) {
    throw invalid('payload.scopeDigest must be 64 lowercase hex chars', { path: 'payload.scopeDigest' });
  }
  if (value.evaluationKind !== 'simulation') {
    throw invalid('payload.evaluationKind must be "simulation"', { path: 'payload.evaluationKind' });
  }
  const extras: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!PAYLOAD_KEYS.has(key)) {
      extras[key] = value[key];
    }
  }
  return {
    ruleRevision,
    ruleControl,
    contentDigest: value.contentDigest,
    scopeDigest: value.scopeDigest,
    evaluationKind: 'simulation',
    evaluationPolicyRevision,
    extras,
  };
}

/** 校验并归一化外部入参；任何不合契约的输入都以显式错误码拒绝。 */
export function parseRuleSimulateDraftRequest(raw: unknown): RuleSimulateDraftRequest {
  if (!isPlainObject(raw)) {
    throw invalid('request body must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!REQUEST_KEYS.has(key)) {
      throw invalid(`request has unexpected property "${key}"`, { property: key });
    }
  }
  if (typeof raw.schemaVersion !== 'string') {
    throw invalid('schemaVersion is required', { path: 'schemaVersion' });
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new RuleSimulateDraftError(
      'SCHEMA_VERSION_MISMATCH',
      `schemaVersion must be "${SCHEMA_VERSION}", received "${raw.schemaVersion}"`,
      422,
      { expected: SCHEMA_VERSION, received: raw.schemaVersion },
    );
  }
  if (
    typeof raw.idempotencyKey !== 'string' ||
    raw.idempotencyKey.length < 1 ||
    raw.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw invalid(`idempotencyKey must be a string of 1..${MAX_IDEMPOTENCY_KEY_LENGTH} chars`, {
      path: 'idempotencyKey',
    });
  }
  if (!isCalendarDate(raw.businessDate)) {
    throw invalid('businessDate must be a valid date in YYYY-MM-DD format', { path: 'businessDate' });
  }
  if (
    typeof raw.reason !== 'string' ||
    raw.reason.length < 1 ||
    raw.reason.length > MAX_REASON_LENGTH
  ) {
    throw invalid(`reason must be a string of 1..${MAX_REASON_LENGTH} chars`, { path: 'reason' });
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: raw.idempotencyKey,
    businessDate: raw.businessDate,
    reason: raw.reason,
    payload: parsePayload(raw.payload),
  };
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function payloadForDigest(payload: RuleSimulateDraftPayload): Record<string, unknown> {
  return {
    ...payload.extras,
    ruleRevision: { id: payload.ruleRevision.id, expectedVersion: payload.ruleRevision.expectedVersion },
    ruleControl: { id: payload.ruleControl.id, expectedVersion: payload.ruleControl.expectedVersion },
    contentDigest: payload.contentDigest,
    scopeDigest: payload.scopeDigest,
    evaluationKind: payload.evaluationKind,
    evaluationPolicyRevision: {
      id: payload.evaluationPolicyRevision.id,
      expectedVersion: payload.evaluationPolicyRevision.expectedVersion,
    },
  };
}

function digestRequest(request: RuleSimulateDraftRequest): string {
  return sha256Hex(
    stableStringify({
      businessDate: request.businessDate,
      reason: request.reason,
      payload: payloadForDigest(request.payload),
    }),
  );
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 19)}.${iso.slice(20, 23)}000Z`;
}

function cloneResponse(
  response: RuleSimulateDraftResponse,
  replayed: boolean,
): RuleSimulateDraftResponse {
  return {
    status: response.status,
    receipt: {
      receiptId: response.receipt.receiptId,
      commandCode: response.receipt.commandCode,
      idempotencyKey: response.receipt.idempotencyKey,
      completedAt: response.receipt.completedAt,
      resultKind: response.receipt.resultKind,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({
        objectType: object.objectType,
        objectId: object.objectId,
        revisionRef: {
          kind: object.revisionRef.kind,
          committedVersion: object.revisionRef.committedVersion,
        },
      })),
    },
    result: {
      ruleRevision: {
        id: response.result.ruleRevision.id,
        rowVersion: response.result.ruleRevision.rowVersion,
        status: response.result.ruleRevision.status,
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler（编排 + 业务 + repo）                                        */
/* ------------------------------------------------------------------ */

/**
 * rule.simulateDraft：对指定规则修订做一次“仿真草稿”，只读校验 CAS，不产生状态变更，
 * 因此 affectedObjects 恒为空数组；同一 idempotencyKey + 同一请求摘要返回重放回执。
 */
export async function handleRuleSimulateDraft(
  raw: unknown,
  deps: SimulateDraftDeps = createInMemoryDeps(),
): Promise<RuleSimulateDraftResponse> {
  const request = parseRuleSimulateDraftRequest(raw);
  const requestDigest = digestRequest(request);

  const existing = await deps.idempotency.get(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.requestDigest !== requestDigest) {
      throw new RuleSimulateDraftError(
        'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
        `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
        409,
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return cloneResponse(existing.response, true);
  }

  const revision = await deps.ruleRevisions.get(request.payload.ruleRevision.id);
  if (revision === undefined) {
    throw new RuleSimulateDraftError(
      'RULE_REVISION_NOT_FOUND',
      `rule revision ${request.payload.ruleRevision.id} not found`,
      404,
      { ruleRevisionId: request.payload.ruleRevision.id },
    );
  }

  if (BigInt(revision.rowVersion) !== BigInt(request.payload.ruleRevision.expectedVersion)) {
    throw new RuleSimulateDraftError(
      'VERSION_CONFLICT',
      `rule revision ${revision.id} version conflict: expected ${request.payload.ruleRevision.expectedVersion}, actual ${revision.rowVersion}`,
      409,
      { ruleRevisionId: revision.id, expectedVersion: request.payload.ruleRevision.expectedVersion, actualVersion: revision.rowVersion },
    );
  }

  const response: RuleSimulateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: deps.newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatCompletedAt(deps.now()),
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: [],
    },
    result: {
      ruleRevision: {
        id: revision.id,
        rowVersion: revision.rowVersion,
        status: revision.status,
      },
    },
  };

  await deps.idempotency.set(request.idempotencyKey, { requestDigest, response });
  return cloneResponse(response, false);
}

export default handleRuleSimulateDraft;
