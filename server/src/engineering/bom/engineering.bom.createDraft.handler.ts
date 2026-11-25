/**
 * engineering.bom.createDraft
 *
 * 分层：handler（入参校验 + 编排 + 幂等）/ service（草稿构建逻辑，内联）/ repo（InMemoryCreateDraftRepo）。
 * 契约：cloud/contracts/schemas/engineering.bom.createDraft.{request,response}.schema.json（只读、冻结）。
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'engineering.bom.createDraft';
export const REQUEST_SCHEMA_VERSION = 'u21-engineering-formula.1';
export const PAYLOAD_SCHEMA_VERSION = 'engineering.bom.program-bound.1';
export const DRAFT_STATE = 'draft';
export const BOM_STRUCTURE_KIND = 'fixed_nested';
export const MAX_LINES = 500;

export const ERROR_CODES = {
  INVALID_REQUEST: 'ENGINEERING_BOM_CREATE_DRAFT_INVALID_REQUEST',
  IDEMPOTENCY_CONFLICT: 'ENGINEERING_BOM_CREATE_DRAFT_IDEMPOTENCY_CONFLICT',
  INTERNAL_ERROR: 'ENGINEERING_BOM_CREATE_DRAFT_INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class EngineeringBomCreateDraftError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly issues: readonly ValidationIssue[];

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus: number,
    issues: readonly ValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'EngineeringBomCreateDraftError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.issues = issues;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/* ------------------------------------------------------------------ */
/* 领域类型（与冻结契约一一对应）                                       */
/* ------------------------------------------------------------------ */

export interface VersionedRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface QuantityBasis {
  readonly basisQuantity: string;
  readonly basisUom: VersionedRef;
}

export interface DraftLineInput {
  readonly clientLineKey: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface CreateDraftPayload {
  readonly schemaVersion: typeof PAYLOAD_SCHEMA_VERSION;
  readonly routeDraft: VersionedRef;
  readonly quantityBasis: QuantityBasis;
  readonly quantityPolicyRevisionId?: string;
  readonly lines: readonly DraftLineInput[];
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObjectSummary {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: string;
}

export interface CommandReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: 'draft';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObjectSummary[];
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftVersion: string;
  readonly state: 'draft';
  readonly draftRevisionId: string;
  readonly contentDigest: string;
  readonly bodyContractCode: typeof PAYLOAD_SCHEMA_VERSION;
  readonly bomStructureKind: 'fixed_nested';
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CommandReceipt;
  readonly result: CreateDraftResult;
  readonly schemaVersion: typeof REQUEST_SCHEMA_VERSION;
}

export interface CreateDraftErrorResponse {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly issues: readonly ValidationIssue[];
  };
}

/* ------------------------------------------------------------------ */
/* 常量与校验原语                                                       */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DECIMAL_QUANTITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VERSION_RE = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = '9223372036854775807';

const TOP_LEVEL_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;

const PAYLOAD_KEYS = [
  'schemaVersion',
  'routeDraft',
  'quantityBasis',
  'quantityPolicyRevisionId',
  'lines',
] as const;

const VERSIONED_REF_KEYS = ['id', 'expectedVersion'] as const;
const QUANTITY_BASIS_KEYS = ['basisQuantity', 'basisUom'] as const;

type AddIssue = (path: string, message: string) => void;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => canonicalize(item)).join(',')}]`;
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object': {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
      return `{${parts.join(',')}}`;
    }
    default:
      return 'null';
  }
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function isValidDateString(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/** 正 BIGINT 十进制字符串（1..19 位、无前导零、<= 9223372036854775807），不经过 JS number。 */
function isPositiveBigintString(value: string): boolean {
  if (!VERSION_RE.test(value)) return false;
  if (value.length !== 19) return true;
  return value <= BIGINT_MAX;
}

interface StringRule {
  readonly min?: number;
  readonly max?: number;
  readonly pattern?: RegExp;
  readonly patternMessage?: string;
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  basePath: string,
  add: AddIssue,
  rule: StringRule = {},
): string | undefined {
  const path = `${basePath}.${key}`;
  const value = obj[key];
  if (value === undefined) {
    add(path, '必填');
    return undefined;
  }
  if (typeof value !== 'string') {
    add(path, '必须是字符串');
    return undefined;
  }
  if (rule.min !== undefined && value.length < rule.min) {
    add(path, `长度不能小于 ${rule.min}`);
  }
  if (rule.max !== undefined && value.length > rule.max) {
    add(path, `长度不能大于 ${rule.max}`);
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    add(path, rule.patternMessage ?? '格式非法');
  }
  return value;
}

function readUuid(
  obj: Record<string, unknown>,
  key: string,
  basePath: string,
  add: AddIssue,
  required: boolean,
): string | undefined {
  const path = `${basePath}.${key}`;
  const value = obj[key];
  if (value === undefined) {
    if (required) add(path, '必填');
    return undefined;
  }
  if (typeof value !== 'string') {
    add(path, '必须是字符串');
    return undefined;
  }
  if (!UUID_RE.test(value)) {
    add(path, '必须是 UUID');
    return undefined;
  }
  return value;
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  add: AddIssue,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      add(`${basePath}.${key}`, '不支持的字段');
    }
  }
}

function parseVersionedRef(value: unknown, path: string, add: AddIssue): VersionedRef | undefined {
  if (value === undefined) {
    add(path, '必填');
    return undefined;
  }
  if (!isPlainObject(value)) {
    add(path, '必须是对象');
    return undefined;
  }
  rejectUnknownKeys(value, VERSIONED_REF_KEYS, path, add);
  const id = readUuid(value, 'id', path, add, true);
  const expectedVersion = readString(value, 'expectedVersion', path, add, { min: 1, max: 19 });
  if (expectedVersion !== undefined && !isPositiveBigintString(expectedVersion)) {
    add(`${path}.expectedVersion`, '必须是正 BIGINT 十进制字符串');
  }
  if (id === undefined || expectedVersion === undefined) return undefined;
  return { id, expectedVersion };
}

function parseQuantityBasis(value: unknown, path: string, add: AddIssue): QuantityBasis | undefined {
  if (value === undefined) {
    add(path, '必填');
    return undefined;
  }
  if (!isPlainObject(value)) {
    add(path, '必须是对象');
    return undefined;
  }
  rejectUnknownKeys(value, QUANTITY_BASIS_KEYS, path, add);
  const basisQuantity = readString(value, 'basisQuantity', path, add, {
    min: 1,
    max: 21,
    pattern: DECIMAL_QUANTITY_RE,
    patternMessage: '必须是十进制数量字符串（最多 6 位小数）',
  });
  const basisUom = parseVersionedRef(value.basisUom, `${path}.basisUom`, add);
  if (basisQuantity === undefined || basisUom === undefined) return undefined;
  return { basisQuantity, basisUom };
}

function parseLines(value: unknown, path: string, add: AddIssue): DraftLineInput[] | undefined {
  if (value === undefined) {
    add(path, '必填');
    return undefined;
  }
  if (!Array.isArray(value)) {
    add(path, '必须是数组');
    return undefined;
  }
  if (value.length < 1) add(path, '至少 1 行');
  if (value.length > MAX_LINES) add(path, `最多 ${MAX_LINES} 行`);

  const lines: DraftLineInput[] = [];
  const seen = new Set<string>();
  value.forEach((item: unknown, index: number) => {
    const itemPath = `${path}[${index}]`;
    if (!isPlainObject(item)) {
      add(itemPath, '必须是对象');
      return;
    }
    const clientLineKey = readString(item, 'clientLineKey', itemPath, add, { min: 1, max: 128 });
    if (clientLineKey === undefined) return;
    if (seen.has(clientLineKey)) {
      add(`${itemPath}.clientLineKey`, '同一草稿内 clientLineKey 不能重复');
      return;
    }
    seen.add(clientLineKey);
    lines.push({ clientLineKey, data: item });
  });
  return lines;
}

function parsePayload(value: unknown, add: AddIssue): CreateDraftPayload | undefined {
  const path = '$.payload';
  if (value === undefined) {
    add(path, '必填');
    return undefined;
  }
  if (!isPlainObject(value)) {
    add(path, '必须是对象');
    return undefined;
  }
  rejectUnknownKeys(value, PAYLOAD_KEYS, path, add);

  const schemaVersion = readString(value, 'schemaVersion', path, add, { min: 1, max: 64 });
  if (schemaVersion !== undefined && schemaVersion !== PAYLOAD_SCHEMA_VERSION) {
    add(`${path}.schemaVersion`, `必须是 ${PAYLOAD_SCHEMA_VERSION}`);
  }
  const routeDraft = parseVersionedRef(value.routeDraft, `${path}.routeDraft`, add);
  const quantityBasis = parseQuantityBasis(value.quantityBasis, `${path}.quantityBasis`, add);
  const quantityPolicyRevisionId = readUuid(value, 'quantityPolicyRevisionId', path, add, false);
  const lines = parseLines(value.lines, `${path}.lines`, add);

  if (
    schemaVersion === undefined ||
    routeDraft === undefined ||
    quantityBasis === undefined ||
    lines === undefined
  ) {
    return undefined;
  }

  const payload: CreateDraftPayload = {
    schemaVersion: PAYLOAD_SCHEMA_VERSION,
    routeDraft,
    quantityBasis,
    lines,
    ...(quantityPolicyRevisionId === undefined ? {} : { quantityPolicyRevisionId }),
  };
  return payload;
}

/** 入参校验：未知字段、格式、边界全部在此收口，失败抛 INVALID_REQUEST（400）并携带字段级 issues。 */
export function parseCreateDraftRequest(raw: unknown): CreateDraftRequest {
  if (!isPlainObject(raw)) {
    throw new EngineeringBomCreateDraftError(
      ERROR_CODES.INVALID_REQUEST,
      '请求体必须是 JSON 对象',
      400,
      [{ path: '$', message: '必须是 JSON 对象' }],
    );
  }

  const issues: ValidationIssue[] = [];
  const add: AddIssue = (path, message) => {
    issues.push({ path, message });
  };

  rejectUnknownKeys(raw, TOP_LEVEL_KEYS, '$', add);

  const schemaVersion = readString(raw, 'schemaVersion', '$', add, { min: 1, max: 64 });
  if (schemaVersion !== undefined && schemaVersion !== REQUEST_SCHEMA_VERSION) {
    add('$.schemaVersion', `必须是 ${REQUEST_SCHEMA_VERSION}`);
  }
  const idempotencyKey = readString(raw, 'idempotencyKey', '$', add, { min: 1, max: 128 });
  const businessDate = readString(raw, 'businessDate', '$', add, { min: 10, max: 10 });
  if (businessDate !== undefined && !isValidDateString(businessDate)) {
    add('$.businessDate', '必须是 YYYY-MM-DD 合法日期');
  }
  const reason = readString(raw, 'reason', '$', add, { min: 1, max: 2000 });
  const approvalRef = readUuid(raw, 'approvalRef', '$', add, true);
  const dependencySnapshotId = readUuid(raw, 'dependencySnapshotId', '$', add, true);
  const payload = parsePayload(raw.payload, add);

  if (
    issues.length > 0 ||
    schemaVersion === undefined ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    approvalRef === undefined ||
    dependencySnapshotId === undefined ||
    payload === undefined
  ) {
    throw new EngineeringBomCreateDraftError(
      ERROR_CODES.INVALID_REQUEST,
      '请求参数校验失败',
      400,
      issues.length > 0 ? issues : [{ path: '$', message: '请求参数校验失败' }],
    );
  }

  return {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    dependencySnapshotId,
    payload,
  };
}

/* ------------------------------------------------------------------ */
/* repo 层                                                              */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  readonly draftId: string;
  readonly draftVersion: string;
  readonly draftRevisionId: string;
  readonly contentDigest: string;
  readonly request: CreateDraftRequest;
  readonly createdAt: string;
}

export interface IdempotencyRecord {
  readonly key: string;
  readonly requestDigest: string;
  readonly response: CreateDraftResponse;
}

export interface CreateDraftRepo {
  findIdempotency(key: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
  saveDraft(record: DraftRecord): Promise<void>;
  getDraft(draftId: string): Promise<DraftRecord | undefined>;
}

export class InMemoryCreateDraftRepo implements CreateDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  get draftCount(): number {
    return this.drafts.size;
  }

  get idempotencyCount(): number {
    return this.idempotency.size;
  }

  async findIdempotency(key: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotency.get(key);
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.key, record);
  }

  async saveDraft(record: DraftRecord): Promise<void> {
    this.drafts.set(record.draftId, record);
  }

  async getDraft(draftId: string): Promise<DraftRecord | undefined> {
    return this.drafts.get(draftId);
  }
}

/* ------------------------------------------------------------------ */
/* handler 层                                                           */
/* ------------------------------------------------------------------ */

export interface CreateDraftHandlerDeps {
  readonly repo: CreateDraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type CreateDraftHandler = (raw: unknown) => Promise<CreateDraftResponse>;

export function createBomCreateDraftHandler(deps: CreateDraftHandlerDeps): CreateDraftHandler {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async (raw: unknown): Promise<CreateDraftResponse> => {
    const request = parseCreateDraftRequest(raw);
    const requestDigest = sha256Hex(canonicalize(request));

    const existing = await deps.repo.findIdempotency(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestDigest !== requestDigest) {
        throw new EngineeringBomCreateDraftError(
          ERROR_CODES.IDEMPOTENCY_CONFLICT,
          '同一 idempotencyKey 已用于不同的请求内容',
          409,
          [{ path: '$.idempotencyKey', message: '该幂等键已被不同内容占用' }],
        );
      }
      return {
        ...existing.response,
        receipt: { ...existing.response.receipt, replayed: true },
      };
    }

    const draftId = newId();
    const draftRevisionId = newId();
    const contentDigest = sha256Hex(canonicalize(request.payload));
    const completedAt = now().toISOString();

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt,
        replayed: false,
        affectedObjects: [
          { objectType: 'engineering.bom.draft', objectId: draftId, version: '1' },
          { objectType: 'engineering.bom.draftRevision', objectId: draftRevisionId, version: '1' },
        ],
      },
      result: {
        draftId,
        draftVersion: '1',
        state: DRAFT_STATE,
        draftRevisionId,
        contentDigest,
        bodyContractCode: PAYLOAD_SCHEMA_VERSION,
        bomStructureKind: BOM_STRUCTURE_KIND,
      },
      schemaVersion: REQUEST_SCHEMA_VERSION,
    };

    await deps.repo.saveDraft({
      draftId,
      draftVersion: response.result.draftVersion,
      draftRevisionId,
      contentDigest,
      request,
      createdAt: completedAt,
    });
    await deps.repo.saveIdempotency({
      key: request.idempotencyKey,
      requestDigest,
      response,
    });

    return response;
  };
}

export function toErrorResponse(error: unknown): CreateDraftErrorResponse {
  if (error instanceof EngineeringBomCreateDraftError) {
    return { error: { code: error.code, message: error.message, issues: error.issues } };
  }
  const message = error instanceof Error ? error.message : '未知错误';
  return { error: { code: ERROR_CODES.INTERNAL_ERROR, message, issues: [] } };
}

export const defaultCreateDraftRepo = new InMemoryCreateDraftRepo();

export const createDraft: CreateDraftHandler = createBomCreateDraftHandler({
  repo: defaultCreateDraftRepo,
});
