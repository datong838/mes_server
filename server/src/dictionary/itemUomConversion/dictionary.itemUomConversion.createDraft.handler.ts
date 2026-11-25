/**
 * dictionary.itemUomConversion.createDraft
 *
 * 分层说明（同文件内分节，职责清晰）：
 *  - handler : 入参校验 + 编排 + 错误码映射
 *  - service : 幂等 / 引用校验 / 草稿创建（execute）
 *  - repo    : InMemoryCreateDraftStore（回执 + 草稿）
 *
 * 契约来源（只读、已冻结）：
 *  cloud/contracts/schemas/dictionary.itemUomConversion.createDraft.request.schema.json
 *  cloud/contracts/schemas/dictionary.itemUomConversion.createDraft.response.schema.json
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'dictionary.itemUomConversion.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const DRAFT_OBJECT_TYPE = 'dictionary.itemUomConversion' as const;

/** 默认依赖注入中的种子数据（真实实现由上游策略/文件服务提供）。 */
export const SEED_POLICY_REVISION_ID = '99999999-9999-4999-8999-999999999999';
export const SEED_EVIDENCE_REVISION_IDS = [
  '88888888-8888-4888-8888-888888888888',
  '77777777-7777-4777-8777-777777777777',
] as const;

/* ------------------------------- 错误模型 ------------------------------- */

export type CreateDraftErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'POLICY_REVISION_NOT_FOUND'
  | 'EVIDENCE_NOT_ACCESSIBLE'
  | 'INTERNAL_ERROR';

export class CommandError extends Error {
  readonly code: CreateDraftErrorCode;
  readonly status: number;
  readonly details: string[];

  constructor(code: CreateDraftErrorCode, message: string, status: number, details: string[] = []) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/* ------------------------------- 契约类型 ------------------------------- */

export type ConversionBasis = 'measured' | 'estimated' | 'theoretical' | 'exact';

export interface ObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface CreateDraftPayload {
  readonly item: ObjectRef;
  readonly fromUom: ObjectRef;
  readonly toUom: ObjectRef;
  readonly factor: string;
  readonly basis: ConversionBasis;
  readonly validFrom: string;
  readonly validTo: string;
  readonly basisEvidenceRevisionIds: string[];
  readonly sourcePolicyRevisionId: string;
}

export interface CreateDraftCommand {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef?: string;
  readonly dependencySnapshotId?: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface Receipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  draftId: string;
  draftVersion: number;
}

export interface CreateDraftSuccessBody {
  status: 'completed';
  receipt: Receipt;
  result: CreateDraftResult;
}

export interface CreateDraftFailureBody {
  status: 'rejected';
  code: CreateDraftErrorCode;
  message: string;
  details: string[];
}

export type CreateDraftHandlerResult =
  | { ok: true; status: 200 | 201; body: CreateDraftSuccessBody }
  | { ok: false; status: number; body: CreateDraftFailureBody };

/* ------------------------------- 校验原语 ------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FACTOR_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;

const ROOT_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);

const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'item',
  'fromUom',
  'toUom',
  'factor',
  'basis',
  'validFrom',
  'validTo',
  'basisEvidenceRevisionIds',
  'sourcePolicyRevisionId',
]);

const REF_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

const BASIS_VALUES: readonly ConversionBasis[] = ['measured', 'estimated', 'theoretical', 'exact'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
  );
}

function rejectAdditionalProperties(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  issues: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      issues.push(`${path}.${key}: additional property is not allowed`);
    }
  }
}

function validateObjectRef(value: unknown, path: string, issues: string[]): ObjectRef | undefined {
  if (!isPlainObject(value)) {
    issues.push(`${path}: must be an object`);
    return undefined;
  }
  rejectAdditionalProperties(value, REF_KEYS, path, issues);

  const rawId = value.id;
  if (!isUuid(rawId)) {
    issues.push(`${path}.id: must be a uuid`);
    return undefined;
  }

  const rawVersion = value.expectedVersion;
  if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
    issues.push(`${path}.expectedVersion: must be an integer >= 1`);
    return undefined;
  }

  return { id: rawId, expectedVersion: rawVersion };
}

function validatePayload(value: unknown, issues: string[]): CreateDraftPayload | undefined {
  if (!isPlainObject(value)) {
    issues.push('$.payload: must be an object');
    return undefined;
  }

  const local: string[] = [];
  rejectAdditionalProperties(value, PAYLOAD_KEYS, '$.payload', local);

  const item = validateObjectRef(value.item, '$.payload.item', local);
  const fromUom = validateObjectRef(value.fromUom, '$.payload.fromUom', local);
  const toUom = validateObjectRef(value.toUom, '$.payload.toUom', local);

  const rawFactor = value.factor;
  let factor: string | undefined;
  if (typeof rawFactor !== 'string' || !FACTOR_RE.test(rawFactor)) {
    local.push('$.payload.factor: must be a numeric(20,6) string with up to 14 integer digits');
  } else if (Number.parseFloat(rawFactor) <= 0) {
    local.push('$.payload.factor: must be strictly greater than 0');
  } else {
    factor = rawFactor;
  }

  const rawBasis = value.basis;
  let basis: ConversionBasis | undefined;
  if (typeof rawBasis !== 'string' || !(BASIS_VALUES as readonly string[]).includes(rawBasis)) {
    local.push(`$.payload.basis: must be one of ${BASIS_VALUES.join('|')}`);
  } else {
    basis = rawBasis as ConversionBasis;
  }

  const rawValidFrom = value.validFrom;
  if (!isCalendarDate(rawValidFrom)) {
    local.push('$.payload.validFrom: must be a calendar date (YYYY-MM-DD)');
  }

  const rawValidTo = value.validTo;
  if (!isCalendarDate(rawValidTo)) {
    local.push('$.payload.validTo: must be a calendar date (YYYY-MM-DD)');
  }

  if (isCalendarDate(rawValidFrom) && isCalendarDate(rawValidTo) && rawValidFrom > rawValidTo) {
    local.push('$.payload.validTo: must not be earlier than validFrom');
  }

  const rawEvidence = value.basisEvidenceRevisionIds;
  let evidenceRevisionIds: string[] | undefined;
  if (!Array.isArray(rawEvidence)) {
    local.push('$.payload.basisEvidenceRevisionIds: must be an array');
  } else if (rawEvidence.length < 1 || rawEvidence.length > 500) {
    local.push('$.payload.basisEvidenceRevisionIds: must contain between 1 and 500 revisions');
  } else {
    const ids: string[] = [];
    for (const entry of rawEvidence) {
      if (!isUuid(entry)) {
        local.push('$.payload.basisEvidenceRevisionIds: every entry must be a uuid');
        ids.length = 0;
        break;
      }
      ids.push(entry);
    }
    if (ids.length > 0 && new Set(ids).size !== ids.length) {
      local.push('$.payload.basisEvidenceRevisionIds: must not contain duplicates');
    }
    if (ids.length > 0) {
      evidenceRevisionIds = ids;
    }
  }

  const rawPolicy = value.sourcePolicyRevisionId;
  let sourcePolicyRevisionId: string | undefined;
  if (!isUuid(rawPolicy)) {
    local.push('$.payload.sourcePolicyRevisionId: must be a uuid');
  } else {
    sourcePolicyRevisionId = rawPolicy;
  }

  if (fromUom !== undefined && toUom !== undefined && fromUom.id === toUom.id) {
    local.push('$.payload.toUom.id: must differ from fromUom.id');
  }

  if (local.length > 0) {
    issues.push(...local);
    return undefined;
  }

  return {
    item: item as ObjectRef,
    fromUom: fromUom as ObjectRef,
    toUom: toUom as ObjectRef,
    factor: factor as string,
    basis: basis as ConversionBasis,
    validFrom: rawValidFrom as string,
    validTo: rawValidTo as string,
    basisEvidenceRevisionIds: evidenceRevisionIds as string[],
    sourcePolicyRevisionId: sourcePolicyRevisionId as string,
  };
}

/**
 * 依据冻结的 request schema 校验入参；任何不合规都以 VALIDATION_ERROR 抛出（含字段路径明细）。
 */
export function validateCreateDraftRequest(raw: unknown): CreateDraftCommand {
  if (!isPlainObject(raw)) {
    throw new CommandError('VALIDATION_ERROR', 'request body must be a JSON object', 400, [
      '$: must be an object',
    ]);
  }

  const issues: string[] = [];
  rejectAdditionalProperties(raw, ROOT_KEYS, '$', issues);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push(`$.schemaVersion: must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = raw.idempotencyKey;
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    issues.push('$.idempotencyKey: must be a string of length 1..128');
  }

  const businessDate = raw.businessDate;
  if (!isCalendarDate(businessDate)) {
    issues.push('$.businessDate: must be a calendar date (YYYY-MM-DD)');
  }

  const reason = raw.reason;
  if (typeof reason !== 'string' || reason.length < 1 || reason.length > 2000) {
    issues.push('$.reason: must be a string of length 1..2000');
  }

  const rawApprovalRef = raw.approvalRef;
  let approvalRef: string | undefined;
  if (rawApprovalRef !== undefined) {
    if (!isUuid(rawApprovalRef)) {
      issues.push('$.approvalRef: must be a uuid');
    } else {
      approvalRef = rawApprovalRef;
    }
  }

  const rawSnapshotId = raw.dependencySnapshotId;
  let dependencySnapshotId: string | undefined;
  if (rawSnapshotId !== undefined) {
    if (!isUuid(rawSnapshotId)) {
      issues.push('$.dependencySnapshotId: must be a uuid');
    } else {
      dependencySnapshotId = rawSnapshotId;
    }
  }

  const payload = validatePayload(raw.payload, issues);

  if (issues.length > 0) {
    throw new CommandError('VALIDATION_ERROR', 'request does not satisfy the frozen contract', 400, issues);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey as string,
    businessDate: businessDate as string,
    reason: reason as string,
    ...(approvalRef !== undefined ? { approvalRef } : {}),
    ...(dependencySnapshotId !== undefined ? { dependencySnapshotId } : {}),
    payload: payload as CreateDraftPayload,
  };
}

/* --------------------------------- repo --------------------------------- */

export interface DraftRecord {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly status: 'draft';
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef?: string;
  readonly dependencySnapshotId?: string;
  readonly payload: CreateDraftPayload;
  readonly createdAt: string;
}

export interface ReceiptRecord {
  readonly receiptId: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly draftId: string;
  readonly draftVersion: number;
  readonly completedAt: string;
}

export class InMemoryCreateDraftStore {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receiptsByKey = new Map<string, ReceiptRecord>();
  private readonly receiptsById = new Map<string, ReceiptRecord>();

  findReceiptByIdempotencyKey(idempotencyKey: string): ReceiptRecord | undefined {
    return this.receiptsByKey.get(idempotencyKey);
  }

  findReceiptById(receiptId: string): ReceiptRecord | undefined {
    return this.receiptsById.get(receiptId);
  }

  findDraft(draftId: string): DraftRecord | undefined {
    return this.drafts.get(draftId);
  }

  listDrafts(): DraftRecord[] {
    return [...this.drafts.values()];
  }

  saveReceipt(record: ReceiptRecord): void {
    this.receiptsByKey.set(record.idempotencyKey, record);
    this.receiptsById.set(record.receiptId, record);
  }

  saveDraft(record: DraftRecord): void {
    this.drafts.set(record.draftId, record);
  }
}

/* -------------------------------- service -------------------------------- */

function canonicalize(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalize(entryValue)}`).join(',')}}`;
}

/** 命令指纹：同一 idempotencyKey 下语义相同 → 复用回执；不同 → 幂等冲突。 */
export function fingerprintCommand(command: CreateDraftCommand): string {
  return createHash('sha256').update(canonicalize(command), 'utf8').digest('hex');
}

export interface CreateDraftDeps {
  readonly store: InMemoryCreateDraftStore;
  readonly now: () => Date;
  readonly newReceiptId: () => string;
  readonly newDraftId: () => string;
  readonly knownPolicyRevisionIds: ReadonlySet<string>;
  readonly accessibleEvidenceRevisionIds: ReadonlySet<string>;
}

function buildSuccessBody(record: ReceiptRecord, replayed: boolean): CreateDraftSuccessBody {
  return {
    status: 'completed',
    receipt: {
      receiptId: record.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: record.idempotencyKey,
      resultKind: 'draft',
      completedAt: record.completedAt,
      replayed,
      affectedObjects: [
        {
          objectType: DRAFT_OBJECT_TYPE,
          objectId: record.draftId,
          version: record.draftVersion,
        },
      ],
    },
    result: { draftId: record.draftId, draftVersion: record.draftVersion },
  };
}

function execute(command: CreateDraftCommand, deps: CreateDraftDeps): CreateDraftHandlerResult {
  const fingerprint = fingerprintCommand(command);

  const existing = deps.store.findReceiptByIdempotencyKey(command.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new CommandError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${command.idempotencyKey}" was already used with a different command`,
        409,
        ['$.idempotencyKey: already used with a different payload'],
      );
    }
    return { ok: true, status: 200, body: buildSuccessBody(existing, true) };
  }

  if (!deps.knownPolicyRevisionIds.has(command.payload.sourcePolicyRevisionId)) {
    throw new CommandError(
      'POLICY_REVISION_NOT_FOUND',
      'sourcePolicyRevisionId is not a current policy revision',
      422,
      ['$.payload.sourcePolicyRevisionId: unknown policy revision'],
    );
  }

  const inaccessible = command.payload.basisEvidenceRevisionIds.filter(
    (id) => !deps.accessibleEvidenceRevisionIds.has(id),
  );
  if (inaccessible.length > 0) {
    throw new CommandError(
      'EVIDENCE_NOT_ACCESSIBLE',
      'one or more evidence revisions are unknown or out of access scope',
      422,
      inaccessible.map((id) => `$.payload.basisEvidenceRevisionIds: ${id} is unknown or not accessible`),
    );
  }

  const completedAt = deps.now().toISOString();
  const draftId = deps.newDraftId();
  const receiptId = deps.newReceiptId();

  const draft: DraftRecord = {
    draftId,
    draftVersion: 1,
    status: 'draft',
    idempotencyKey: command.idempotencyKey,
    businessDate: command.businessDate,
    reason: command.reason,
    ...(command.approvalRef !== undefined ? { approvalRef: command.approvalRef } : {}),
    ...(command.dependencySnapshotId !== undefined
      ? { dependencySnapshotId: command.dependencySnapshotId }
      : {}),
    payload: command.payload,
    createdAt: completedAt,
  };
  deps.store.saveDraft(draft);

  const receipt: ReceiptRecord = {
    receiptId,
    idempotencyKey: command.idempotencyKey,
    fingerprint,
    draftId,
    draftVersion: draft.draftVersion,
    completedAt,
  };
  deps.store.saveReceipt(receipt);

  return { ok: true, status: 201, body: buildSuccessBody(receipt, false) };
}

function toFailure(error: unknown): CreateDraftHandlerResult {
  if (error instanceof CommandError) {
    return {
      ok: false,
      status: error.status,
      body: {
        status: 'rejected',
        code: error.code,
        message: error.message,
        details: [...error.details],
      },
    };
  }
  const message = error instanceof Error ? error.message : 'unexpected error';
  return {
    ok: false,
    status: 500,
    body: { status: 'rejected', code: 'INTERNAL_ERROR', message, details: [] },
  };
}

/* -------------------------------- handler -------------------------------- */

export type CreateDraftHandler = (raw: unknown) => CreateDraftHandlerResult;

export function createCreateDraftHandler(overrides: Partial<CreateDraftDeps> = {}): CreateDraftHandler {
  const deps: CreateDraftDeps = {
    store: overrides.store ?? new InMemoryCreateDraftStore(),
    now: overrides.now ?? (() => new Date()),
    newReceiptId: overrides.newReceiptId ?? (() => randomUUID()),
    newDraftId: overrides.newDraftId ?? (() => randomUUID()),
    knownPolicyRevisionIds: overrides.knownPolicyRevisionIds ?? new Set<string>([SEED_POLICY_REVISION_ID]),
    accessibleEvidenceRevisionIds:
      overrides.accessibleEvidenceRevisionIds ?? new Set<string>(SEED_EVIDENCE_REVISION_IDS),
  };

  return function handleCreateDraft(raw: unknown): CreateDraftHandlerResult {
    try {
      const command = validateCreateDraftRequest(raw);
      return execute(command, deps);
    } catch (error) {
      return toFailure(error);
    }
  };
}

/** 模块级默认实例（生产装配由 server 启动时替换依赖）。 */
export const createDraftHandler: CreateDraftHandler = createCreateDraftHandler();

export const handleCreateDraft: CreateDraftHandler = createDraftHandler;

export default createDraftHandler;
