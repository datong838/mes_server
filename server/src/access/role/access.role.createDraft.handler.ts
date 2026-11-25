/**
 * M-access / access.role.createDraft
 *
 * 契约：urn:mrpmes:auth416:access.role.createDraft.request/response
 * - 入参校验（handler 层）：字段白名单 + 长度/格式/日期合法性 + 必填项
 * - 业务（service 层）：幂等键去重、草稿版本初始化、内容摘要计算、authorityEffect 固定为 none
 * - 数据访问（repo 层）：幂等记录存取（内存实现，可替换）
 */
import { createHash, randomUUID } from 'node:crypto';

/* -------------------------------------------------------------------------- */
/* 契约常量与类型                                                              */
/* -------------------------------------------------------------------------- */

export const CREATE_DRAFT_SCHEMA_VERSION = 'u21-authority-lifecycle.design.1' as const;
export type CreateDraftSchemaVersion = typeof CREATE_DRAFT_SCHEMA_VERSION;

export type JsonObject = Record<string, unknown>;

export type ErrorCode = 'INVALID_REQUEST' | 'IDEMPOTENCY_CONFLICT' | 'INTERNAL_ERROR';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

/** 已通过校验的请求模型（对应 request.schema.json） */
export interface CreateDraftRequest {
  readonly schemaVersion: CreateDraftSchemaVersion;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: JsonObject;
  readonly body: JsonObject;
}

/** response.result */
export interface CreateDraftResultPayload {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly draftVersion: string;
  readonly contentDigest: string;
  readonly authorityEffect: 'none';
}

/** 对应 response.schema.json */
export interface CreateDraftResponse {
  readonly schemaVersion: CreateDraftSchemaVersion;
  readonly receiptId: string;
  readonly completedAt: string;
  readonly result: CreateDraftResultPayload;
}

export type HandlerResult =
  | { readonly ok: true; readonly response: CreateDraftResponse; readonly replayed: boolean }
  | { readonly ok: false; readonly error: HandlerError };

export type ParseResult =
  | { readonly ok: true; readonly value: CreateDraftRequest }
  | { readonly ok: false; readonly error: HandlerError };

/* -------------------------------------------------------------------------- */
/* 校验常量                                                                    */
/* -------------------------------------------------------------------------- */

const KNOWN_REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'body',
];

/** sourceContext 指向 urn:mrpmes:auth416:document.ref，已知字段强制为非空字符串 */
const SOURCE_CONTEXT_STRING_KEYS: readonly string[] = [
  'documentId',
  'documentType',
  'revisionId',
  'uri',
  'kind',
  'ref',
];

const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const REASON_MAX_LENGTH = 2000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const INITIAL_DRAFT_VERSION = '1';

/* -------------------------------------------------------------------------- */
/* 通用工具                                                                    */
/* -------------------------------------------------------------------------- */

export function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.prototype.toString.call(value) === '[object Object]';
}

/** 校验 YYYY-MM-DD 且必须是真实存在的日历日 */
export function isValidBusinessDate(value: string): boolean {
  const matched = DATE_PATTERN.exec(value);
  if (matched === null) {
    return false;
  }
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day;
}

function sortForKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortForKey(item));
  }
  if (isPlainObject(value)) {
    const sorted: JsonObject = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortForKey(value[key]);
    }
    return sorted;
  }
  return value;
}

/** 确定性序列化：对象键递归排序，保证摘要与键顺序无关 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sortForKey(value));
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 草稿内容摘要（不含 idempotencyKey，用于 response.result.contentDigest） */
export function contentDigestOf(request: CreateDraftRequest): string {
  return sha256Hex(
    canonicalJsonStringify({
      businessDate: request.businessDate,
      reason: request.reason,
      sourceContext: request.sourceContext,
      body: request.body,
    }),
  );
}

/** 幂等指纹（同一 idempotencyKey 下内容是否一致） */
export function requestFingerprintOf(request: CreateDraftRequest): string {
  return sha256Hex(
    canonicalJsonStringify({
      schemaVersion: request.schemaVersion,
      businessDate: request.businessDate,
      reason: request.reason,
      sourceContext: request.sourceContext,
      body: request.body,
    }),
  );
}

function failure(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): { readonly ok: false; readonly error: HandlerError } {
  const error: HandlerError = details === undefined ? { code, message } : { code, message, details };
  return { ok: false, error };
}

function isKnownRequestKey(key: string): boolean {
  return KNOWN_REQUEST_KEYS.includes(key);
}

/* -------------------------------------------------------------------------- */
/* handler 层：入参校验                                                        */
/* -------------------------------------------------------------------------- */

export function parseCreateDraftRequest(raw: unknown): ParseResult {
  if (!isPlainObject(raw)) {
    return failure('INVALID_REQUEST', '请求体必须是 JSON 对象', {
      issues: [{ path: '$', message: 'expected a JSON object' }],
    });
  }

  const issues: ValidationIssue[] = [];

  for (const key of Object.keys(raw)) {
    if (!isKnownRequestKey(key)) {
      issues.push({ path: `$.${key}`, message: '未定义字段（additionalProperties: false）' });
    }
  }

  const schemaVersion: unknown = raw['schemaVersion'];
  if (schemaVersion !== CREATE_DRAFT_SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `必须等于 "${CREATE_DRAFT_SCHEMA_VERSION}"` });
  }

  const idempotencyKey: unknown = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string') {
    issues.push({ path: '$.idempotencyKey', message: '必须是字符串' });
  } else if (idempotencyKey.length < 1 || idempotencyKey.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    issues.push({
      path: '$.idempotencyKey',
      message: `长度必须在 1..${IDEMPOTENCY_KEY_MAX_LENGTH} 之间`,
    });
  }

  const businessDate: unknown = raw['businessDate'];
  if (typeof businessDate !== 'string') {
    issues.push({ path: '$.businessDate', message: '必须是字符串' });
  } else if (!isValidBusinessDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: '必须是合法的 YYYY-MM-DD 日期' });
  }

  const reason: unknown = raw['reason'];
  if (typeof reason !== 'string') {
    issues.push({ path: '$.reason', message: '必须是字符串' });
  } else if (reason.length < 1 || reason.length > REASON_MAX_LENGTH) {
    issues.push({ path: '$.reason', message: `长度必须在 1..${REASON_MAX_LENGTH} 之间` });
  }

  const sourceContext: unknown = raw['sourceContext'];
  if (!isPlainObject(sourceContext) || Object.keys(sourceContext).length === 0) {
    issues.push({ path: '$.sourceContext', message: '必须是非空对象（document.ref）' });
  } else {
    for (const key of SOURCE_CONTEXT_STRING_KEYS) {
      const fieldValue = sourceContext[key];
      if (fieldValue !== undefined && (typeof fieldValue !== 'string' || fieldValue.length === 0)) {
        issues.push({ path: `$.sourceContext.${key}`, message: '必须是非空字符串' });
      }
    }
  }

  const body: unknown = raw['body'];
  if (!isPlainObject(body) || Object.keys(body).length === 0) {
    issues.push({ path: '$.body', message: '必须是非空对象（role.body）' });
  }

  if (issues.length > 0) {
    return failure('INVALID_REQUEST', '请求参数校验失败', { issues });
  }

  // 二次收窄：保证进入业务层的数据类型确定（上面的 issues 分支已返回）
  if (
    schemaVersion !== CREATE_DRAFT_SCHEMA_VERSION
    || typeof idempotencyKey !== 'string'
    || typeof businessDate !== 'string'
    || typeof reason !== 'string'
    || !isPlainObject(sourceContext)
    || !isPlainObject(body)
  ) {
    return failure('INTERNAL_ERROR', '请求校验结果与类型断言不一致');
  }

  return {
    ok: true,
    value: {
      schemaVersion,
      idempotencyKey,
      businessDate,
      reason,
      sourceContext,
      body,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* repo 层：幂等记录存储                                                       */
/* -------------------------------------------------------------------------- */

export interface DraftRecord {
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly response: CreateDraftResponse;
  readonly storedAt: string;
}

export interface DraftRepo {
  find(idempotencyKey: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
  size(): number;
}

export function createInMemoryDraftRepo(): DraftRepo {
  const store = new Map<string, DraftRecord>();
  return {
    find(idempotencyKey: string): DraftRecord | undefined {
      return store.get(idempotencyKey);
    },
    save(record: DraftRecord): void {
      store.set(record.idempotencyKey, record);
    },
    size(): number {
      return store.size;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* service + handler 编排                                                      */
/* -------------------------------------------------------------------------- */

export interface HandlerOptions {
  readonly repo?: DraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type CreateDraftHandler = (raw: unknown) => HandlerResult;

function cloneResponse(response: CreateDraftResponse): CreateDraftResponse {
  return JSON.parse(JSON.stringify(response)) as CreateDraftResponse;
}

export function createCreateDraftHandler(options: HandlerOptions = {}): CreateDraftHandler {
  const repo: DraftRepo = options.repo ?? createInMemoryDraftRepo();
  const now: () => Date = options.now ?? (() => new Date());
  const newId: () => string = options.newId ?? (() => randomUUID());

  return function handle(raw: unknown): HandlerResult {
    const parsed = parseCreateDraftRequest(raw);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const request = parsed.value;
    const fingerprint = requestFingerprintOf(request);

    const existing = repo.find(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestFingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: '相同 idempotencyKey 已存在不同内容的请求，拒绝重复提交',
            details: {
              idempotencyKey: request.idempotencyKey,
              storedFingerprint: existing.requestFingerprint,
              incomingFingerprint: fingerprint,
            },
          },
        };
      }
      return { ok: true, response: cloneResponse(existing.response), replayed: true };
    }

    try {
      const completedAt = now().toISOString();
      const response: CreateDraftResponse = {
        schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
        receiptId: newId(),
        completedAt,
        result: {
          draftId: newId(),
          draftRevisionId: newId(),
          draftVersion: INITIAL_DRAFT_VERSION,
          contentDigest: contentDigestOf(request),
          authorityEffect: 'none',
        },
      };

      repo.save({
        idempotencyKey: request.idempotencyKey,
        requestFingerprint: fingerprint,
        response,
        storedAt: completedAt,
      });

      return { ok: true, response: cloneResponse(response), replayed: false };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'unexpected error';
      return failure('INTERNAL_ERROR', `创建角色草稿失败：${message}`);
    }
  };
}

/** 默认单例（生产装配使用；测试请使用 createCreateDraftHandler 注入依赖） */
export const handleCreateDraft: CreateDraftHandler = createCreateDraftHandler();
