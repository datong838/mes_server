/**
 * M-subcontract / subcontract.order.createDraft
 *
 * 分层说明（单文件内实现，但边界清晰）：
 * - handler：handleCreateDraft —— 入参校验编排 + 错误码映射（不抛异常给调用方）
 * - service：createDraft —— 幂等判定、版本生成、响应装配
 * - repo：InMemoryDraftOrderRepo —— 以 idempotencyKey 为键的幂等回执存储
 *
 * 契约：cloud/contracts/schemas/subcontract.order.createDraft.{request,response}.schema.json（只读冻结）
 */
import { randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

export const CREATE_DRAFT_SCHEMA_VERSION = 'u21-material-conversion-draft.1';

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_SHORT_TEXT_LENGTH = 64;
const MAX_MEDIUM_TEXT_LENGTH = 128;
const MAX_REMARK_LENGTH = 512;
const MAX_UNIT_LENGTH = 16;

const REQUEST_FIELDS: readonly string[] = ['schemaVersion', 'idempotencyKey', 'body', 'sourceContext'];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;

/* ------------------------------------------------------------------ */
/* 错误模型                                                            */
/* ------------------------------------------------------------------ */

export type SubcontractOrderErrorCode = 'INVALID_REQUEST' | 'IDEMPOTENCY_KEY_REUSED' | 'STORE_UNAVAILABLE';

const ERROR_STATUS: Record<SubcontractOrderErrorCode, number> = {
  INVALID_REQUEST: 400,
  IDEMPOTENCY_KEY_REUSED: 409,
  STORE_UNAVAILABLE: 503,
};

export interface SubcontractOrderErrorOptions {
  readonly status?: number;
  readonly details?: unknown;
}

export class SubcontractOrderError extends Error {
  readonly code: SubcontractOrderErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: SubcontractOrderErrorCode,
    message: string,
    options: SubcontractOrderErrorOptions = {},
  ) {
    super(message);
    this.name = 'SubcontractOrderError';
    this.code = code;
    this.status = options.status ?? ERROR_STATUS[code];
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

function invalid(message: string, details?: unknown): SubcontractOrderError {
  const options: SubcontractOrderErrorOptions = details === undefined ? {} : { details };
  return new SubcontractOrderError('INVALID_REQUEST', message, options);
}

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export interface OrderDraftItem {
  readonly materialId?: string;
  readonly quantity?: number;
  readonly unit?: string;
  readonly [key: string]: unknown;
}

export interface OrderDraftBody {
  readonly orderNo?: string;
  readonly customerId?: string;
  readonly contractNo?: string;
  readonly remark?: string;
  readonly items?: readonly OrderDraftItem[];
  readonly [key: string]: unknown;
}

export interface DocumentRef {
  readonly docType?: string;
  readonly docId?: string;
  readonly docVersion?: string;
  readonly [key: string]: unknown;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof CREATE_DRAFT_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly body: OrderDraftBody;
  readonly sourceContext: DocumentRef;
}

export interface CreateDraftResultPayload {
  readonly draftId: string;
  readonly revisionId: string;
  readonly version: string;
  readonly state: 'draft';
  readonly formalCreated: false;
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof CREATE_DRAFT_SCHEMA_VERSION;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: CreateDraftResultPayload;
}

/* ------------------------------------------------------------------ */
/* 基础校验工具                                                        */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalid(`${field} 必须是字符串`);
  }
  if (value.length === 0) {
    throw invalid(`${field} 不能为空`);
  }
  if (value.trim().length === 0) {
    throw invalid(`${field} 不能是纯空白字符`);
  }
  if (value.length > maxLength) {
    throw invalid(`${field} 长度不能超过 ${maxLength}`);
  }
  return value;
}

function requireBoundedString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalid(`${field} 必须是字符串`);
  }
  if (value.length > maxLength) {
    throw invalid(`${field} 长度不能超过 ${maxLength}`);
  }
  return value;
}

function requirePositiveQuantity(value: unknown, field: string): number {
  const numeric = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric <= 0) {
    throw invalid(`${field} 必须是大于 0 的数值`);
  }
  return numeric;
}

function requireUuid(value: string, field: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new SubcontractOrderError('STORE_UNAVAILABLE', `无法生成合法的 ${field}`, { status: 503 });
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* 入参校验（handler 层）                                              */
/* ------------------------------------------------------------------ */

function validateItems(value: unknown): readonly OrderDraftItem[] {
  if (!Array.isArray(value)) {
    throw invalid('body.items 必须是数组');
  }
  return value.map((rawItem, index) => {
    if (!isPlainObject(rawItem)) {
      throw invalid(`body.items[${index}] 必须是 JSON 对象`);
    }
    const normalized: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(rawItem)) {
      switch (key) {
        case 'quantity':
          normalized.quantity = requirePositiveQuantity(raw, `body.items[${index}].quantity`);
          break;
        case 'unit':
          normalized.unit = requireNonEmptyString(raw, `body.items[${index}].unit`, MAX_UNIT_LENGTH);
          break;
        case 'materialId':
          normalized.materialId = requireNonEmptyString(raw, `body.items[${index}].materialId`, MAX_SHORT_TEXT_LENGTH);
          break;
        default:
          normalized[key] = raw;
          break;
      }
    }
    return normalized as OrderDraftItem;
  });
}

function validateBody(value: unknown): OrderDraftBody {
  if (!isPlainObject(value)) {
    throw invalid('body 必须是 JSON 对象');
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    switch (key) {
      case 'orderNo':
      case 'customerId':
      case 'contractNo':
        normalized[key] = requireNonEmptyString(raw, `body.${key}`, MAX_SHORT_TEXT_LENGTH);
        break;
      case 'remark':
        normalized.remark = requireBoundedString(raw, 'body.remark', MAX_REMARK_LENGTH);
        break;
      case 'items':
        normalized.items = validateItems(raw);
        break;
      default:
        normalized[key] = raw;
        break;
    }
  }
  return normalized as OrderDraftBody;
}

function validateSourceContext(value: unknown): DocumentRef {
  if (!isPlainObject(value)) {
    throw invalid('sourceContext 必须是 JSON 对象');
  }
  const docType = requireNonEmptyString(value.docType, 'sourceContext.docType', MAX_SHORT_TEXT_LENGTH);
  const docId = requireNonEmptyString(value.docId, 'sourceContext.docId', MAX_MEDIUM_TEXT_LENGTH);
  const normalized: Record<string, unknown> = { ...value, docType, docId };
  const rawVersion = value.docVersion;
  if (rawVersion !== undefined && rawVersion !== null) {
    normalized.docVersion = requireNonEmptyString(rawVersion, 'sourceContext.docVersion', MAX_SHORT_TEXT_LENGTH);
  }
  return normalized as DocumentRef;
}

/** handler 层：严格按冻结 schema 校验（additionalProperties: false） */
export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  if (!isPlainObject(input)) {
    throw invalid('请求体必须是 JSON 对象');
  }
  for (const key of Object.keys(input)) {
    if (!REQUEST_FIELDS.includes(key)) {
      throw invalid(`存在未定义字段: ${key}`);
    }
  }
  if (input.schemaVersion !== CREATE_DRAFT_SCHEMA_VERSION) {
    throw invalid(`schemaVersion 必须为 ${CREATE_DRAFT_SCHEMA_VERSION}`);
  }
  const idempotencyKey = requireNonEmptyString(input.idempotencyKey, 'idempotencyKey', MAX_IDEMPOTENCY_KEY_LENGTH);
  const body = validateBody(input.body);
  const sourceContext = validateSourceContext(input.sourceContext);
  return {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    idempotencyKey,
    body,
    sourceContext,
  };
}

/* ------------------------------------------------------------------ */
/* repo 层：幂等回执存储                                               */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  readonly draftId: string;
  readonly revisionId: string;
  readonly snapshotId: string;
  readonly version: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}

export interface DraftOrderRepo {
  findByIdempotencyKey(idempotencyKey: string): DraftRecord | undefined;
  save(idempotencyKey: string, record: DraftRecord): void;
  size(): number;
}

export class InMemoryDraftOrderRepo implements DraftOrderRepo {
  private readonly records = new Map<string, DraftRecord>();

  findByIdempotencyKey(idempotencyKey: string): DraftRecord | undefined {
    return this.records.get(idempotencyKey);
  }

  save(idempotencyKey: string, record: DraftRecord): void {
    this.records.set(idempotencyKey, record);
  }

  size(): number {
    return this.records.size;
  }
}

const defaultRepo = new InMemoryDraftOrderRepo();

/* ------------------------------------------------------------------ */
/* 稳定序列化（幂等指纹）                                              */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

function fingerprintOf(request: CreateDraftRequest): string {
  return stableStringify({
    schemaVersion: request.schemaVersion,
    body: request.body,
    sourceContext: request.sourceContext,
  });
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  readonly repo?: DraftOrderRepo;
  readonly clock?: () => Date;
  readonly newId?: () => string;
}

export function createDraft(input: unknown, deps: CreateDraftDeps = {}): CreateDraftResponse {
  // 1) 入参校验
  const request = validateCreateDraftRequest(input);

  const repo = deps.repo ?? defaultRepo;
  const now = deps.clock ? deps.clock() : new Date();
  const nowMillis = now.getTime();
  if (!Number.isFinite(nowMillis)) {
    throw new SubcontractOrderError('STORE_UNAVAILABLE', '系统时钟不可用', { status: 503 });
  }
  const newId = deps.newId ?? randomUUID;
  const completedAt = now.toISOString();
  const fingerprint = fingerprintOf(request);

  // 2) 幂等判定
  const existing = repo.findByIdempotencyKey(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new SubcontractOrderError(
        'IDEMPOTENCY_KEY_REUSED',
        `幂等键 ${request.idempotencyKey} 已被不同报文占用`,
        { status: 409 },
      );
    }
    // 同一幂等键 + 同一报文：复用已创建的草稿，只签发新的回执
    return {
      schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
      receiptId: requireUuid(newId(), 'receiptId'),
      snapshotId: existing.snapshotId,
      completedAt,
      replayed: false,
      result: {
        draftId: existing.draftId,
        revisionId: existing.revisionId,
        version: existing.version,
        state: 'draft',
        formalCreated: false,
      },
    };
  }

  // 3) 首次创建草稿 + 落库
  const draftId = requireUuid(newId(), 'draftId');
  const revisionId = requireUuid(newId(), 'revisionId');
  const snapshotId = requireUuid(newId(), 'snapshotId');
  const version = '1';
  if (!VERSION_PATTERN.test(version)) {
    throw new SubcontractOrderError('STORE_UNAVAILABLE', '草稿版本号不合法', { status: 503 });
  }

  const record: DraftRecord = {
    draftId,
    revisionId,
    snapshotId,
    version,
    fingerprint,
    createdAt: completedAt,
  };
  repo.save(request.idempotencyKey, record);

  return {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    receiptId: requireUuid(newId(), 'receiptId'),
    snapshotId,
    completedAt,
    replayed: false,
    result: {
      draftId,
      revisionId,
      version,
      state: 'draft',
      formalCreated: false,
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler 层：错误码映射                                              */
/* ------------------------------------------------------------------ */

export interface CreateDraftHandlerError {
  readonly code: SubcontractOrderErrorCode;
  readonly message: string;
  readonly status: number;
  readonly details?: unknown;
}

export interface CreateDraftHandlerSuccess {
  readonly ok: true;
  readonly value: CreateDraftResponse;
}

export interface CreateDraftHandlerFailure {
  readonly ok: false;
  readonly error: CreateDraftHandlerError;
}

export type CreateDraftHandlerResult = CreateDraftHandlerSuccess | CreateDraftHandlerFailure;

export function handleCreateDraft(input: unknown, deps: CreateDraftDeps = {}): CreateDraftHandlerResult {
  try {
    return { ok: true, value: createDraft(input, deps) };
  } catch (error) {
    if (error instanceof SubcontractOrderError) {
      const failure: CreateDraftHandlerError = {
        code: error.code,
        message: error.message,
        status: error.status,
      };
      if (error.details !== undefined) {
        return { ok: false, error: { ...failure, details: error.details } };
      }
      return { ok: false, error: failure };
    }
    throw error;
  }
}
