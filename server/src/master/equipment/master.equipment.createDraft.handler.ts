import { createHash, randomUUID } from 'node:crypto';

/** 命令码，与冻结契约 master.equipment.createDraft.response.schema.json 一致 */
export const COMMAND_CODE = 'master.equipment.createDraft' as const;
/** 请求契约版本，request.schema.json 中 schemaVersion 为 const */
export const SCHEMA_VERSION = 'u21-core.1' as const;
/** 受影响对象类型（注册对象类型） */
export const DRAFT_OBJECT_TYPE = 'master.equipment.draft' as const;
export const DRAFT_INITIAL_VERSION = 1;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;

const TOP_LEVEL_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;
const PAYLOAD_KEYS = ['target', 'fields'] as const;
const FIELD_KEYS = [
  'siteId',
  'departmentId',
  'code',
  'name',
  'equipmentKind',
  'capacityPerHour',
  'capacityUomId',
  'maxBilletLengthMm',
] as const;
const REF_KEYS = ['id', 'expectedVersion'] as const;
const EQUIPMENT_KINDS = ['press', 'furnace', 'cnc', 'line', 'other'] as const;

export type EquipmentKind = (typeof EQUIPMENT_KINDS)[number];
export type ChangeKind = 'create' | 'amend';

export interface RefTarget {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface EquipmentDraftFields {
  readonly siteId: RefTarget;
  readonly departmentId: RefTarget;
  readonly code: string;
  readonly name: string;
  readonly equipmentKind: EquipmentKind;
  readonly capacityPerHour?: string;
  readonly capacityUomId?: RefTarget;
  readonly maxBilletLengthMm?: string;
}

export interface CreateDraftPayload {
  readonly target?: RefTarget;
  readonly fields: EquipmentDraftFields;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId?: string;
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

export interface CreateDraftResultBody {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
}

export interface CreateDraftSuccess {
  readonly status: 'completed';
  readonly receipt: CommandReceipt;
  readonly result: CreateDraftResultBody;
}

export type CreateDraftErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_CONTEXT'
  | 'REPOSITORY_ERROR';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface CommandError {
  readonly code: CreateDraftErrorCode;
  readonly message: string;
  readonly issues?: readonly ValidationIssue[];
}

export type CommandOutcome =
  | { readonly ok: true; readonly response: CreateDraftSuccess }
  | { readonly ok: false; readonly error: CommandError };

export interface CommandContext {
  readonly tenantId: string;
  readonly actorId: string;
}

/* ------------------------------ repository ------------------------------ */

export interface EquipmentDraftRecord {
  readonly tenantId: string;
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId?: string;
  readonly fields: EquipmentDraftFields;
  readonly createdAt: string;
}

export interface StoredReceipt {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly response: CreateDraftSuccess;
}

export interface EquipmentDraftRepository {
  findReceipt(tenantId: string, idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveDraft(record: EquipmentDraftRecord): Promise<void>;
  saveReceipt(receipt: StoredReceipt): Promise<void>;
  findDraft(tenantId: string, draftId: string): Promise<EquipmentDraftRecord | undefined>;
}

/** 单进程内存实现，供 handler 单测与本地联调使用；生产替换为持久化实现。 */
export class InMemoryEquipmentDraftRepository implements EquipmentDraftRepository {
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly drafts = new Map<string, EquipmentDraftRecord>();

  private receiptKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}\u0000${idempotencyKey}`;
  }

  private draftKey(tenantId: string, draftId: string): string {
    return `${tenantId}\u0000${draftId}`;
  }

  async findReceipt(tenantId: string, idempotencyKey: string): Promise<StoredReceipt | undefined> {
    return this.receipts.get(this.receiptKey(tenantId, idempotencyKey));
  }

  async saveDraft(record: EquipmentDraftRecord): Promise<void> {
    this.drafts.set(this.draftKey(record.tenantId, record.draftId), record);
  }

  async saveReceipt(receipt: StoredReceipt): Promise<void> {
    this.receipts.set(this.receiptKey(receipt.tenantId, receipt.idempotencyKey), receipt);
  }

  async findDraft(tenantId: string, draftId: string): Promise<EquipmentDraftRecord | undefined> {
    return this.drafts.get(this.draftKey(tenantId, draftId));
  }

  listDrafts(tenantId: string): EquipmentDraftRecord[] {
    return [...this.drafts.values()].filter((draft) => draft.tenantId === tenantId);
  }
}

/* ------------------------------- validation ----------------------------- */

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function rejectUnknownKeys(
  obj: JsonObject,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issues.push({ path: path === '' ? key : `${path}.${key}`, message: 'is not allowed' });
    }
  }
}

function readField(
  obj: JsonObject,
  key: string,
  path: string,
  issues: ValidationIssue[],
  required: boolean,
): unknown {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) {
    if (required) issues.push({ path: `${path}.${key}`, message: 'is required' });
    return undefined;
  }
  return obj[key];
}

interface StringRule {
  readonly required: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
  readonly patternMessage?: string;
  readonly enumValues?: readonly string[];
  readonly uuid?: boolean;
  readonly date?: boolean;
}

function readStringField(
  obj: JsonObject,
  key: string,
  path: string,
  issues: ValidationIssue[],
  rule: StringRule,
): string | undefined {
  const raw = readField(obj, key, path, issues, rule.required);
  if (raw === undefined) return undefined;
  const fieldPath = `${path}.${key}`;
  if (typeof raw !== 'string') {
    issues.push({ path: fieldPath, message: 'must be a string' });
    return undefined;
  }
  let valid = true;
  if (rule.minLength !== undefined && raw.length < rule.minLength) {
    issues.push({ path: fieldPath, message: `must be at least ${rule.minLength} characters long` });
    valid = false;
  }
  if (rule.maxLength !== undefined && raw.length > rule.maxLength) {
    issues.push({ path: fieldPath, message: `must be at most ${rule.maxLength} characters long` });
    valid = false;
  }
  if (rule.pattern !== undefined && !rule.pattern.test(raw)) {
    issues.push({ path: fieldPath, message: rule.patternMessage ?? 'has an invalid format' });
    valid = false;
  }
  if (rule.uuid === true && !UUID_PATTERN.test(raw)) {
    issues.push({ path: fieldPath, message: 'must be a uuid' });
    valid = false;
  }
  if (rule.date === true && !isValidCalendarDate(raw)) {
    issues.push({ path: fieldPath, message: 'must be a valid calendar date (YYYY-MM-DD)' });
    valid = false;
  }
  if (rule.enumValues !== undefined && !rule.enumValues.includes(raw)) {
    issues.push({ path: fieldPath, message: `must be one of: ${rule.enumValues.join(', ')}` });
    valid = false;
  }
  return valid ? raw : undefined;
}

function readIntField(
  obj: JsonObject,
  key: string,
  path: string,
  issues: ValidationIssue[],
  required: boolean,
  minimum?: number,
): number | undefined {
  const raw = readField(obj, key, path, issues, required);
  if (raw === undefined) return undefined;
  const fieldPath = `${path}.${key}`;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    issues.push({ path: fieldPath, message: 'must be an integer' });
    return undefined;
  }
  if (minimum !== undefined && raw < minimum) {
    issues.push({ path: fieldPath, message: `must be >= ${minimum}` });
    return undefined;
  }
  return raw;
}

function expectObject(raw: unknown, path: string, issues: ValidationIssue[]): JsonObject | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  return raw;
}

function parseRefValue(raw: unknown, path: string, issues: ValidationIssue[]): RefTarget | undefined {
  const obj = expectObject(raw, path, issues);
  if (!obj) return undefined;
  rejectUnknownKeys(obj, REF_KEYS, path, issues);
  const id = readStringField(obj, 'id', path, issues, { required: true, uuid: true });
  const expectedVersion = readIntField(obj, 'expectedVersion', path, issues, true, 1);
  if (id === undefined || expectedVersion === undefined) return undefined;
  return { id, expectedVersion };
}

function parseRefField(
  obj: JsonObject,
  key: string,
  path: string,
  issues: ValidationIssue[],
  required: boolean,
): RefTarget | undefined {
  const raw = readField(obj, key, path, issues, required);
  if (raw === undefined) return undefined;
  return parseRefValue(raw, `${path}.${key}`, issues);
}

function parseFields(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): EquipmentDraftFields | undefined {
  const obj = expectObject(raw, path, issues);
  if (!obj) return undefined;
  rejectUnknownKeys(obj, FIELD_KEYS, path, issues);

  const siteId = parseRefField(obj, 'siteId', path, issues, true);
  const departmentId = parseRefField(obj, 'departmentId', path, issues, true);
  const code = readStringField(obj, 'code', path, issues, {
    required: true,
    minLength: 1,
    maxLength: 64,
  });
  const name = readStringField(obj, 'name', path, issues, {
    required: true,
    minLength: 1,
    maxLength: 200,
  });
  const equipmentKind = readStringField(obj, 'equipmentKind', path, issues, {
    required: true,
    minLength: 1,
    maxLength: 64,
    enumValues: EQUIPMENT_KINDS,
  });
  const capacityPerHour = readStringField(obj, 'capacityPerHour', path, issues, {
    required: false,
    pattern: DECIMAL_PATTERN,
    patternMessage: 'must be a non-negative decimal with at most 14 integer and 6 fraction digits',
  });
  const capacityUomId = parseRefField(obj, 'capacityUomId', path, issues, false);
  const maxBilletLengthMm = readStringField(obj, 'maxBilletLengthMm', path, issues, {
    required: false,
    pattern: DECIMAL_PATTERN,
    patternMessage: 'must be a non-negative decimal with at most 14 integer and 6 fraction digits',
  });

  if (
    siteId === undefined ||
    departmentId === undefined ||
    code === undefined ||
    name === undefined ||
    equipmentKind === undefined
  ) {
    return undefined;
  }

  return {
    siteId,
    departmentId,
    code,
    name,
    equipmentKind: equipmentKind as EquipmentKind,
    ...(capacityPerHour === undefined ? {} : { capacityPerHour }),
    ...(capacityUomId === undefined ? {} : { capacityUomId }),
    ...(maxBilletLengthMm === undefined ? {} : { maxBilletLengthMm }),
  };
}

function parsePayload(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): CreateDraftPayload | undefined {
  const obj = expectObject(raw, path, issues);
  if (!obj) return undefined;
  rejectUnknownKeys(obj, PAYLOAD_KEYS, path, issues);
  const target = parseRefField(obj, 'target', path, issues, false);
  const fields = parseFields(readField(obj, 'fields', path, issues, true), `${path}.fields`, issues);
  if (fields === undefined) return undefined;
  return { fields, ...(target === undefined ? {} : { target }) };
}

export type ParseResult =
  | { readonly ok: true; readonly value: CreateDraftRequest }
  | { readonly ok: false; readonly error: CommandError };

/** 按冻结的 request schema 做严格校验（additionalProperties=false + 全部约束）。 */
export function parseCreateDraftRequest(raw: unknown): ParseResult {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'request body must be a JSON object',
        issues: [{ path: '$', message: 'must be an object' }],
      },
    };
  }

  const issues: ValidationIssue[] = [];
  rejectUnknownKeys(raw, TOP_LEVEL_KEYS, '$', issues);

  const schemaVersion = readStringField(raw, 'schemaVersion', '$', issues, {
    required: true,
    minLength: 1,
  });
  if (schemaVersion !== undefined && schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }
  const idempotencyKey = readStringField(raw, 'idempotencyKey', '$', issues, {
    required: true,
    minLength: 1,
    maxLength: 128,
  });
  const businessDate = readStringField(raw, 'businessDate', '$', issues, {
    required: true,
    date: true,
  });
  const reason = readStringField(raw, 'reason', '$', issues, {
    required: true,
    minLength: 1,
    maxLength: 2000,
  });
  const approvalRef = readStringField(raw, 'approvalRef', '$', issues, {
    required: true,
    uuid: true,
  });
  const dependencySnapshotId = readStringField(raw, 'dependencySnapshotId', '$', issues, {
    required: false,
    uuid: true,
  });
  const payload = parsePayload(readField(raw, 'payload', '$', issues, true), '$.payload', issues);

  if (
    issues.length > 0 ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    approvalRef === undefined ||
    payload === undefined
  ) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'request does not satisfy master.equipment.createDraft.request schema',
        issues: issues.length > 0 ? issues : [{ path: '$', message: 'invalid request' }],
      },
    };
  }

  const value: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    payload,
    ...(dependencySnapshotId === undefined ? {} : { dependencySnapshotId }),
  };
  return { ok: true, value };
}

/* --------------------------------- hash --------------------------------- */

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const obj = value as JsonObject;
  const keys = Object.keys(obj).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`);
  return `{${entries.join(',')}}`;
}

/** 幂等指纹：同一 idempotencyKey 下请求体必须完全一致。 */
export function computeRequestHash(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request), 'utf8').digest('hex');
}

/* -------------------------------- handler ------------------------------- */

export interface CreateDraftDeps {
  readonly repository: EquipmentDraftRepository;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type CreateDraftHandler = (ctx: CommandContext, raw: unknown) => Promise<CommandOutcome>;

function validateContext(ctx: CommandContext): CommandError | undefined {
  const raw: unknown = ctx;
  if (!isPlainObject(raw)) {
    return { code: 'INVALID_CONTEXT', message: 'authenticated tenant/actor context is required' };
  }
  const tenantId = raw['tenantId'];
  const actorId = raw['actorId'];
  if (typeof tenantId !== 'string' || tenantId.trim() === '') {
    return { code: 'INVALID_CONTEXT', message: 'tenantId is required and must be non-empty' };
  }
  if (typeof actorId !== 'string' || actorId.trim() === '') {
    return { code: 'INVALID_CONTEXT', message: 'actorId is required and must be non-empty' };
  }
  return undefined;
}

function withReplayed(response: CreateDraftSuccess, replayed: boolean): CreateDraftSuccess {
  return {
    status: response.status,
    receipt: { ...response.receipt, replayed },
    result: response.result,
  };
}

/**
 * master.equipment.createDraft：设备身份与能力建立变更草稿。
 * 编排：上下文校验 → 契约校验 → 幂等回执查询 → 落草稿 → 落回执。
 */
export function createEquipmentDraftHandler(deps: CreateDraftDeps): CreateDraftHandler {
  const repository = deps.repository;
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  return async function handle(ctx: CommandContext, raw: unknown): Promise<CommandOutcome> {
    const contextError = validateContext(ctx);
    if (contextError !== undefined) {
      return { ok: false, error: contextError };
    }

    const parsed = parseCreateDraftRequest(raw);
    if (!parsed.ok) {
      return parsed;
    }
    const request = parsed.value;
    const requestHash = computeRequestHash(request);

    try {
      const existing = await repository.findReceipt(ctx.tenantId, request.idempotencyKey);
      if (existing !== undefined) {
        if (existing.requestHash !== requestHash) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message:
                'idempotencyKey has already been used with a different request payload for this tenant',
            },
          };
        }
        return { ok: true, response: withReplayed(existing.response, true) };
      }

      const completedAt = now().toISOString();
      const draftId = newId();
      const draftVersion = DRAFT_INITIAL_VERSION;
      const changeKind: ChangeKind = request.payload.target === undefined ? 'create' : 'amend';

      const record: EquipmentDraftRecord = {
        tenantId: ctx.tenantId,
        draftId,
        draftVersion,
        changeKind,
        idempotencyKey: request.idempotencyKey,
        requestHash,
        businessDate: request.businessDate,
        reason: request.reason,
        approvalRef: request.approvalRef,
        fields: request.payload.fields,
        createdAt: completedAt,
        ...(request.dependencySnapshotId === undefined
          ? {}
          : { dependencySnapshotId: request.dependencySnapshotId }),
      };
      await repository.saveDraft(record);

      const response: CreateDraftSuccess = {
        status: 'completed',
        receipt: {
          receiptId: newId(),
          commandCode: COMMAND_CODE,
          idempotencyKey: request.idempotencyKey,
          resultKind: 'draft',
          completedAt,
          replayed: false,
          affectedObjects: [
            { objectType: DRAFT_OBJECT_TYPE, objectId: draftId, version: draftVersion },
          ],
        },
        result: { draftId, draftVersion, changeKind },
      };
      await repository.saveReceipt({
        tenantId: ctx.tenantId,
        idempotencyKey: request.idempotencyKey,
        requestHash,
        response,
      });

      return { ok: true, response };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'REPOSITORY_ERROR',
          message: error instanceof Error ? error.message : 'unexpected repository failure',
        },
      };
    }
  };
}
