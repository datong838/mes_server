import { createHash, randomUUID } from 'node:crypto';

/** 冻结契约版本号，对齐 cloud/contracts/schemas/transport.freight.createDraft.*.schema.json */
export const CREATE_DRAFT_SCHEMA_VERSION = 'u21-transport.design.1' as const;

export type CreateDraftErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_CONFLICT' | 'INTERNAL';

/** 统一错误类型：携带稳定错误码与字段级明细，供 handler 层直接映射 HTTP/总线错误。 */
export class CreateDraftError extends Error {
  readonly code: CreateDraftErrorCode;
  readonly details: readonly string[];

  constructor(code: CreateDraftErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, CreateDraftError.prototype);
  }
}

export type JsonObject = Record<string, unknown>;

export interface CreateDraftRequest {
  readonly schemaVersion: typeof CREATE_DRAFT_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: JsonObject;
  readonly body: JsonObject;
}

export interface CreateDraftResultPayload {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly draftVersion: string;
  readonly contentDigest: string;
  readonly state: 'draft';
  readonly formalEffect: 'none';
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof CREATE_DRAFT_SCHEMA_VERSION;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: CreateDraftResultPayload;
}

export type CreateDraftOutcome =
  | { readonly ok: true; readonly data: CreateDraftResponse }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: CreateDraftErrorCode;
        readonly message: string;
        readonly details: readonly string[];
      };
    };

export interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface IdempotencyStore {
  get(key: string): IdempotencyRecord | undefined;
  set(key: string, record: IdempotencyRecord): void;
}

/** 幂等仓储（repo 层）：真实实现可替换为持久化存储，这里给出可测试内存实现。 */
export function createInMemoryIdempotencyStore(): IdempotencyStore {
  const records = new Map<string, IdempotencyRecord>();
  return {
    get(key: string): IdempotencyRecord | undefined {
      return records.get(key);
    },
    set(key: string, record: IdempotencyRecord): void {
      records.set(key, record);
    },
  };
}

export interface CreateDraftDeps {
  readonly store?: IdempotencyStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const DEFAULT_STORE: IdempotencyStore = createInMemoryIdempotencyStore();

const ALLOWED_REQUEST_KEY_SET: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'body',
]);

const BUSINESS_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const REASON_MAX_LENGTH = 2000;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidBusinessDate(value: string): boolean {
  if (!BUSINESS_DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** 稳定序列化：保证同一逻辑负载得到同一指纹（键排序、无 undefined 噪声）。 */
function stableSerialize(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  const kind = typeof value;
  if (kind === 'string') {
    return JSON.stringify(value);
  }
  if (kind === 'number') {
    return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  }
  if (kind === 'boolean') {
    return value === true ? 'true' : 'false';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return 'null';
}

function sha256Hex(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** 入参校验：严格对齐冻结 request schema（additionalProperties=false + 字段约束）。 */
export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  if (!isPlainObject(input)) {
    throw new CreateDraftError('INVALID_ARGUMENT', 'request payload must be a JSON object', [
      '$: expected object',
    ]);
  }

  const issues: string[] = [];

  for (const key of Object.keys(input)) {
    if (!ALLOWED_REQUEST_KEY_SET.has(key)) {
      issues.push(`$: unexpected property "${key}"`);
    }
  }

  const rawSchemaVersion = input['schemaVersion'];
  if (rawSchemaVersion !== CREATE_DRAFT_SCHEMA_VERSION) {
    issues.push(`$.schemaVersion: expected "${CREATE_DRAFT_SCHEMA_VERSION}"`);
  }

  let idempotencyKey = '';
  const rawIdempotencyKey = input['idempotencyKey'];
  if (typeof rawIdempotencyKey !== 'string') {
    issues.push('$.idempotencyKey: expected string');
  } else if (
    rawIdempotencyKey.length < 1 ||
    rawIdempotencyKey.length > IDEMPOTENCY_KEY_MAX_LENGTH
  ) {
    issues.push(`$.idempotencyKey: expected 1..${IDEMPOTENCY_KEY_MAX_LENGTH} characters`);
  } else {
    idempotencyKey = rawIdempotencyKey;
  }

  let businessDate = '';
  const rawBusinessDate = input['businessDate'];
  if (typeof rawBusinessDate !== 'string' || !isValidBusinessDate(rawBusinessDate)) {
    issues.push('$.businessDate: expected a valid date in YYYY-MM-DD');
  } else {
    businessDate = rawBusinessDate;
  }

  let reason = '';
  const rawReason = input['reason'];
  if (typeof rawReason !== 'string' || rawReason.length < 1 || rawReason.length > REASON_MAX_LENGTH) {
    issues.push(`$.reason: expected 1..${REASON_MAX_LENGTH} characters`);
  } else {
    reason = rawReason;
  }

  let sourceContext: JsonObject = {};
  const rawSourceContext = input['sourceContext'];
  if (!isPlainObject(rawSourceContext)) {
    issues.push('$.sourceContext: expected object');
  } else {
    sourceContext = rawSourceContext;
  }

  let body: JsonObject = {};
  const rawBody = input['body'];
  if (!isPlainObject(rawBody)) {
    issues.push('$.body: expected object');
  } else {
    body = rawBody;
  }

  if (issues.length > 0) {
    throw new CreateDraftError('INVALID_ARGUMENT', 'request validation failed', issues);
  }

  return {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    sourceContext,
    body,
  };
}

/**
 * 业务入口（handler + service + repo 合并实现）：
 * 1) 入参校验 → 2) 幂等查重/冲突判定 → 3) 生成草稿与快照回执。
 */
export async function createDraft(
  input: unknown,
  deps: CreateDraftDeps = {},
): Promise<CreateDraftResponse> {
  const request = validateCreateDraftRequest(input);
  const store = deps.store ?? DEFAULT_STORE;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const fingerprint = sha256Hex(stableSerialize(request));

  const existing = store.get(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new CreateDraftError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey has been used with a different payload',
        [`$.idempotencyKey: conflict for "${request.idempotencyKey}"`],
      );
    }
    return existing.response;
  }

  const contentDigest = sha256Hex(stableSerialize(request.body));
  const completedAt = now().toISOString();

  const response: CreateDraftResponse = {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    receiptId: newId(),
    snapshotId: newId(),
    completedAt,
    replayed: false,
    result: {
      draftId: newId(),
      draftRevisionId: newId(),
      draftVersion: '1',
      contentDigest,
      state: 'draft',
      formalEffect: 'none',
    },
  };

  store.set(request.idempotencyKey, { fingerprint, response });
  return response;
}

/** 不抛异常版本：便于传输层按错误码统一封包。 */
export async function createDraftSafe(
  input: unknown,
  deps: CreateDraftDeps = {},
): Promise<CreateDraftOutcome> {
  try {
    const data = await createDraft(input, deps);
    return { ok: true, data };
  } catch (error) {
    if (error instanceof CreateDraftError) {
      return {
        ok: false,
        error: { code: error.code, message: error.message, details: error.details },
      };
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    return { ok: false, error: { code: 'INTERNAL', message, details: [] } };
  }
}

export const handleCreateDraft = createDraft;
export const createDraftHandler = createDraft;
