/**
 * M-quality / quality 域 —— quality.case.createDraft（客诉问题建立草稿）。
 *
 * 分层说明（本文件内合并三层）：
 *  - repo      : QualityCaseDraftRepo / InMemoryQualityCaseDraftRepo（幂等登记 + 草稿行）
 *  - service   : createCreateDraftHandler（幂等判定 + 草稿编排 + 回执组装）
 *  - handler   : parseCreateDraftRequest（严格入参校验，对应冻结 schema，additionalProperties=false）+ 错误码
 *
 * 契约：cloud/contracts/schemas/quality.case.createDraft.{request,response}.schema.json（只读）
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.case.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

export type QualityCaseErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_KEY_REUSED';

export class QualityCaseError extends Error {
  readonly code: QualityCaseErrorCode;
  readonly field: string | undefined;

  constructor(code: QualityCaseErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'QualityCaseError';
    this.code = code;
    this.field = field;
  }
}

function invalid(field: string, message: string): QualityCaseError {
  return new QualityCaseError('INVALID_ARGUMENT', `${field}: ${message}`, field);
}

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export interface ObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface Quantity {
  readonly value: string;
  readonly uomId: string;
}

export interface CreateDraftPayload {
  readonly partner: ObjectRef;
  readonly item: ObjectRef;
  readonly lot: ObjectRef;
  readonly reportedAt: string;
  readonly totalQuantity: Quantity;
  readonly defectQuantity: Quantity;
  readonly description: string;
  readonly ownerUserId?: string;
  readonly evidenceRevisionIds: readonly string[];
  readonly draftPolicyRevisionId: string;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObject {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface CommandReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: 'draft';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly state: 'draft';
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CommandReceipt;
  readonly result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 基础校验工具                                                        */
/* ------------------------------------------------------------------ */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(field, 'must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function assertKnownKeys(record: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw invalid(`${field}.${key}`, 'is not allowed (additionalProperties: false)');
    }
  }
}

function requireField(record: Record<string, unknown>, key: string, field: string): unknown {
  const value = record[key];
  if (value === undefined) {
    throw invalid(`${field}.${key}`, 'is required');
  }
  return value;
}

function parseString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw invalid(field, 'must be a string');
  }
  if (value.length < min || value.length > max) {
    throw invalid(field, `length must be between ${min} and ${max}`);
  }
  return value;
}

function parseUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid(field, 'must be a uuid');
  }
  return value;
}

function parseDate(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw invalid(field, 'must be a string');
  }
  const matched = DATE_PATTERN.exec(value);
  if (matched === null) {
    throw invalid(field, 'must be a date formatted as YYYY-MM-DD');
  }
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(utc.getTime()) ||
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw invalid(field, 'is not a real calendar date');
  }
  return value;
}

function parseDateTime(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_TIME_PATTERN.test(value)) {
    throw invalid(field, 'must be an RFC 3339 date-time ending with Z or a numeric offset');
  }
  if (Number.isNaN(Date.parse(value))) {
    throw invalid(field, 'is not a valid instant');
  }
  return value;
}

interface DecimalParts {
  readonly int: string;
  readonly frac: string;
}

function decimalParts(value: string): DecimalParts {
  const dot = value.indexOf('.');
  const rawInt = dot === -1 ? value : value.slice(0, dot);
  const rawFrac = dot === -1 ? '' : value.slice(dot + 1);
  const int = rawInt.replace(/^0+/, '') || '0';
  const frac = `${rawFrac}000000`.slice(0, 6);
  return { int, frac };
}

function compareDecimal(left: string, right: string): number {
  const a = decimalParts(left);
  const b = decimalParts(right);
  if (a.int.length !== b.int.length) {
    return a.int.length > b.int.length ? 1 : -1;
  }
  if (a.int !== b.int) {
    return a.int > b.int ? 1 : -1;
  }
  if (a.frac !== b.frac) {
    return a.frac > b.frac ? 1 : -1;
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* request 校验（字段以冻结 schema 为准）                              */
/* ------------------------------------------------------------------ */

const ROOT_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;

const OBJECT_REF_KEYS = ['id', 'expectedVersion'] as const;
const QUANTITY_KEYS = ['value', 'uomId'] as const;

const PAYLOAD_KEYS = [
  'partner',
  'item',
  'lot',
  'reportedAt',
  'totalQuantity',
  'defectQuantity',
  'description',
  'ownerUserId',
  'evidenceRevisionIds',
  'draftPolicyRevisionId',
] as const;

function parseObjectRef(value: unknown, field: string): ObjectRef {
  const record = asRecord(value, field);
  assertKnownKeys(record, OBJECT_REF_KEYS, field);
  const id = parseUuid(requireField(record, 'id', field), `${field}.id`);
  const expectedVersion = requireField(record, 'expectedVersion', field);
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw invalid(`${field}.expectedVersion`, 'must be an integer >= 1');
  }
  return { id, expectedVersion };
}

function parseQuantity(value: unknown, field: string): Quantity {
  const record = asRecord(value, field);
  assertKnownKeys(record, QUANTITY_KEYS, field);
  const rawValue = requireField(record, 'value', field);
  if (typeof rawValue !== 'string' || !DECIMAL_PATTERN.test(rawValue)) {
    throw invalid(`${field}.value`, 'must be a decimal string with at most 6 fraction digits');
  }
  if (compareDecimal(rawValue, '0') <= 0) {
    throw invalid(`${field}.value`, 'must be strictly greater than 0');
  }
  const uomId = parseUuid(requireField(record, 'uomId', field), `${field}.uomId`);
  return { value: rawValue, uomId };
}

function parseEvidenceRevisionIds(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw invalid(field, 'must be an array');
  }
  if (value.length < 1 || value.length > 500) {
    throw invalid(field, 'must contain between 1 and 500 items');
  }
  return value.map((item: unknown, index: number) => parseUuid(item, `${field}[${index}]`));
}

function parseCreateDraftPayload(value: unknown, field: string): CreateDraftPayload {
  const record = asRecord(value, field);
  assertKnownKeys(record, PAYLOAD_KEYS, field);

  const partner = parseObjectRef(requireField(record, 'partner', field), `${field}.partner`);
  const item = parseObjectRef(requireField(record, 'item', field), `${field}.item`);
  const lot = parseObjectRef(requireField(record, 'lot', field), `${field}.lot`);
  const reportedAt = parseDateTime(requireField(record, 'reportedAt', field), `${field}.reportedAt`);
  const totalQuantity = parseQuantity(requireField(record, 'totalQuantity', field), `${field}.totalQuantity`);
  const defectQuantity = parseQuantity(
    requireField(record, 'defectQuantity', field),
    `${field}.defectQuantity`,
  );
  const description = parseString(requireField(record, 'description', field), `${field}.description`, 1, 2000);
  const evidenceRevisionIds = parseEvidenceRevisionIds(
    requireField(record, 'evidenceRevisionIds', field),
    `${field}.evidenceRevisionIds`,
  );
  const draftPolicyRevisionId = parseUuid(
    requireField(record, 'draftPolicyRevisionId', field),
    `${field}.draftPolicyRevisionId`,
  );

  // 领域守卫：缺陷数量必须与总量同量纲，且不得大于总量。
  if (defectQuantity.uomId !== totalQuantity.uomId) {
    throw invalid(`${field}.defectQuantity.uomId`, 'must be compatible with totalQuantity.uomId');
  }
  if (compareDecimal(defectQuantity.value, totalQuantity.value) > 0) {
    throw invalid(`${field}.defectQuantity.value`, 'must not be greater than totalQuantity.value');
  }

  const ownerRaw = record['ownerUserId'];
  const ownerUserId = ownerRaw === undefined ? undefined : parseUuid(ownerRaw, `${field}.ownerUserId`);

  return {
    partner,
    item,
    lot,
    reportedAt,
    totalQuantity,
    defectQuantity,
    description,
    evidenceRevisionIds,
    draftPolicyRevisionId,
    ...(ownerUserId === undefined ? {} : { ownerUserId }),
  };
}

/** 严格解析 + 校验 quality.case.createDraft 请求体，失败抛 QualityCaseError('INVALID_ARGUMENT')。 */
export function parseCreateDraftRequest(raw: unknown): CreateDraftRequest {
  const root = asRecord(raw, '$');
  assertKnownKeys(root, ROOT_KEYS, '$');

  const schemaVersionRaw = requireField(root, 'schemaVersion', '$');
  if (schemaVersionRaw !== SCHEMA_VERSION) {
    throw invalid('$.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = parseString(requireField(root, 'idempotencyKey', '$'), '$.idempotencyKey', 1, 128);
  const businessDate = parseDate(requireField(root, 'businessDate', '$'), '$.businessDate');
  const reason = parseString(requireField(root, 'reason', '$'), '$.reason', 1, 2000);
  const approvalRef = parseUuid(requireField(root, 'approvalRef', '$'), '$.approvalRef');
  const dependencySnapshotId = parseUuid(
    requireField(root, 'dependencySnapshotId', '$'),
    '$.dependencySnapshotId',
  );
  const payload = parseCreateDraftPayload(requireField(root, 'payload', '$'), 'payload');

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    dependencySnapshotId,
    payload,
  };
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface StoredCommandResult {
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface DraftRecord {
  readonly draftId: string;
  readonly draftVersion: number;
}

export interface QualityCaseDraftRepo {
  findResultByIdempotencyKey(idempotencyKey: string): StoredCommandResult | undefined;
  saveResult(idempotencyKey: string, result: StoredCommandResult): void;
  insertDraft(draftId: string): DraftRecord;
}

export class InMemoryQualityCaseDraftRepo implements QualityCaseDraftRepo {
  private readonly results = new Map<string, StoredCommandResult>();
  private readonly drafts = new Map<string, DraftRecord>();

  findResultByIdempotencyKey(idempotencyKey: string): StoredCommandResult | undefined {
    return this.results.get(idempotencyKey);
  }

  saveResult(idempotencyKey: string, result: StoredCommandResult): void {
    this.results.set(idempotencyKey, result);
  }

  insertDraft(draftId: string): DraftRecord {
    const draft: DraftRecord = { draftId, draftVersion: 1 };
    this.drafts.set(draftId, draft);
    return draft;
  }

  get draftCount(): number {
    return this.drafts.size;
  }

  get resultCount(): number {
    return this.results.size;
  }

  clear(): void {
    this.results.clear();
    this.drafts.clear();
  }
}

/* ------------------------------------------------------------------ */
/* service + handler 编排                                              */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  readonly repo: QualityCaseDraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type CreateDraftHandler = (raw: unknown) => CreateDraftResponse;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',');
  return `{${body}}`;
}

function fingerprintOf(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request), 'utf8').digest('hex');
}

export function createCreateDraftHandler(deps: CreateDraftDeps): CreateDraftHandler {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return (raw: unknown): CreateDraftResponse => {
    const request = parseCreateDraftRequest(raw);
    const fingerprint = fingerprintOf(request);

    const stored = deps.repo.findResultByIdempotencyKey(request.idempotencyKey);
    if (stored !== undefined) {
      if (stored.fingerprint !== fingerprint) {
        throw new QualityCaseError(
          'IDEMPOTENCY_KEY_REUSED',
          `idempotencyKey ${request.idempotencyKey} was already used with a different request body`,
          '$.idempotencyKey',
        );
      }
      return {
        status: 'completed',
        receipt: { ...stored.response.receipt, replayed: true },
        result: { ...stored.response.result },
      };
    }

    const draft = deps.repo.insertDraft(newId());
    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt: now().toISOString(),
        replayed: false,
        affectedObjects: [
          {
            objectType: 'quality.case',
            objectId: draft.draftId,
            version: draft.draftVersion,
          },
        ],
      },
      result: {
        draftId: draft.draftId,
        draftVersion: draft.draftVersion,
        state: 'draft',
      },
    };

    deps.repo.saveResult(request.idempotencyKey, { fingerprint, response });
    return response;
  };
}

export interface CreateDraftFailure {
  readonly ok: false;
  readonly error: {
    readonly code: QualityCaseErrorCode;
    readonly message: string;
    readonly field: string | undefined;
  };
}

export interface CreateDraftSuccess {
  readonly ok: true;
  readonly response: CreateDraftResponse;
}

export type CreateDraftOutcome = CreateDraftSuccess | CreateDraftFailure;

/** 边界适配：把 QualityCaseError 转成携带错误码的失败结果，其他异常继续抛出。 */
export function toOutcome(run: () => CreateDraftResponse): CreateDraftOutcome {
  try {
    return { ok: true, response: run() };
  } catch (error) {
    if (error instanceof QualityCaseError) {
      return { ok: false, error: { code: error.code, message: error.message, field: error.field } };
    }
    throw error;
  }
}

const defaultRepo = new InMemoryQualityCaseDraftRepo();

/** 默认单例 handler（进程内幂等登记）。 */
export const createDraft: CreateDraftHandler = createCreateDraftHandler({ repo: defaultRepo });
