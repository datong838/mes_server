/**
 * master.warehouse.createDraft —— 仓库建立变更草稿
 *
 * 单文件三层实现（NodeNext / strict）：
 *   - parseCreateDraftRequest：入参校验（字段级 issues + 稳定错误码），对应 handler 层
 *   - handleMasterWarehouseCreateDraft：编排幂等判定与业务规则，对应 service 层
 *   - WarehouseDraftRepo / InMemoryWarehouseDraftRepo：数据访问，对应 repo 层
 *
 * 契约来源（只读）：
 *   cloud/contracts/schemas/master.warehouse.createDraft.request.schema.json
 *   cloud/contracts/schemas/master.warehouse.createDraft.response.schema.json
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'master.warehouse.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const DRAFT_OBJECT_TYPE = 'master.warehouse.draft' as const;

export const WAREHOUSE_KINDS = ['raw', 'wip', 'finished', 'subcontract', 'scrap'] as const;
export type WarehouseKind = (typeof WAREHOUSE_KINDS)[number];
export type ChangeKind = 'create' | 'amend';

export type ErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_CONFLICT' | 'CONFLICT';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class CommandError extends Error {
  readonly code: ErrorCode;
  readonly issues: readonly ValidationIssue[];

  constructor(code: ErrorCode, message: string, issues: readonly ValidationIssue[] = []) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.issues = issues;
  }
}

/* ------------------------------------------------------------------ 契约类型 */

export interface VersionedRef {
  id: string;
  expectedVersion: number;
}

export interface WarehouseDraftFields {
  siteId: VersionedRef;
  code: string;
  name: string;
  warehouseKind: WarehouseKind;
}

export interface CreateDraftPayload {
  target?: VersionedRef;
  fields: WarehouseDraftFields;
  sourceEvidenceRevisionIds: string[];
  policyRevisionId: string;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: CreateDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface CommandReceipt {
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
  changeKind: ChangeKind;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: CreateDraftResult;
}

/* ------------------------------------------------------------------ 校验工具 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, path: string, issues: ValidationIssue[]): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  return value;
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issues.push({ path: path === '$' ? `$.${key}` : `${path}.${key}`, message: 'is not an allowed property' });
    }
  }
}

interface StringFieldOptions {
  required: boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  patternMessage?: string;
}

function readStringField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  opts: StringFieldOptions,
): string | undefined {
  const raw = obj[key];
  const propertyPath = `${path}.${key}`;
  if (raw === undefined) {
    if (opts.required) {
      issues.push({ path: propertyPath, message: 'is required' });
    }
    return undefined;
  }
  if (typeof raw !== 'string') {
    issues.push({ path: propertyPath, message: 'must be a string' });
    return undefined;
  }
  const minLength = opts.minLength ?? 0;
  if (raw.length < minLength) {
    issues.push({ path: propertyPath, message: `must contain at least ${minLength} character(s)` });
    return undefined;
  }
  if (opts.maxLength !== undefined && raw.length > opts.maxLength) {
    issues.push({ path: propertyPath, message: `must contain at most ${opts.maxLength} character(s)` });
    return undefined;
  }
  if (opts.pattern !== undefined && !opts.pattern.test(raw)) {
    issues.push({ path: propertyPath, message: opts.patternMessage ?? 'has an invalid format' });
    return undefined;
  }
  return raw;
}

interface IntFieldOptions {
  required: boolean;
  min?: number;
  max?: number;
}

function readIntField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  opts: IntFieldOptions,
): number | undefined {
  const raw = obj[key];
  const propertyPath = `${path}.${key}`;
  if (raw === undefined) {
    if (opts.required) {
      issues.push({ path: propertyPath, message: 'is required' });
    }
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    issues.push({ path: propertyPath, message: 'must be an integer' });
    return undefined;
  }
  if (opts.min !== undefined && raw < opts.min) {
    issues.push({ path: propertyPath, message: `must be greater than or equal to ${opts.min}` });
    return undefined;
  }
  if (opts.max !== undefined && raw > opts.max) {
    issues.push({ path: propertyPath, message: `must be less than or equal to ${opts.max}` });
    return undefined;
  }
  return raw;
}

interface UuidArrayOptions {
  required: boolean;
  minItems?: number;
  maxItems?: number;
}

function readUuidArrayField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  opts: UuidArrayOptions,
): string[] | undefined {
  const raw = obj[key];
  const propertyPath = `${path}.${key}`;
  if (raw === undefined) {
    if (opts.required) {
      issues.push({ path: propertyPath, message: 'is required' });
    }
    return undefined;
  }
  if (!Array.isArray(raw)) {
    issues.push({ path: propertyPath, message: 'must be an array' });
    return undefined;
  }
  const minItems = opts.minItems ?? 0;
  if (raw.length < minItems) {
    issues.push({ path: propertyPath, message: `must contain at least ${minItems} item(s)` });
    return undefined;
  }
  if (opts.maxItems !== undefined && raw.length > opts.maxItems) {
    issues.push({ path: propertyPath, message: `must contain at most ${opts.maxItems} item(s)` });
    return undefined;
  }
  const items: string[] = [];
  let invalid = false;
  for (let index = 0; index < raw.length; index += 1) {
    const item: unknown = raw[index];
    if (typeof item !== 'string' || !UUID_RE.test(item)) {
      issues.push({ path: `${propertyPath}[${index}]`, message: 'must be a uuid' });
      invalid = true;
      continue;
    }
    items.push(item);
  }
  return invalid ? undefined : items;
}

function isValidCalendarDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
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

function readVersionedRef(value: unknown, path: string, issues: ValidationIssue[]): VersionedRef | undefined {
  const obj = requireObject(value, path, issues);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(obj, ['id', 'expectedVersion'], path, issues);
  const id = readStringField(obj, 'id', path, issues, {
    required: true,
    pattern: UUID_RE,
    patternMessage: 'must be a uuid',
  });
  const expectedVersion = readIntField(obj, 'expectedVersion', path, issues, { required: true, min: 1 });
  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function parseFields(value: unknown, path: string, issues: ValidationIssue[]): WarehouseDraftFields | undefined {
  const obj = requireObject(value, path, issues);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(obj, ['siteId', 'code', 'name', 'warehouseKind'], path, issues);

  const siteId = readVersionedRef(obj['siteId'], `${path}.siteId`, issues);
  const code = readStringField(obj, 'code', path, issues, { required: true, minLength: 1, maxLength: 64 });
  const name = readStringField(obj, 'name', path, issues, { required: true, minLength: 1, maxLength: 200 });
  const warehouseKindRaw = readStringField(obj, 'warehouseKind', path, issues, {
    required: true,
    minLength: 1,
    maxLength: 64,
  });

  let warehouseKind: WarehouseKind | undefined;
  if (warehouseKindRaw !== undefined) {
    if ((WAREHOUSE_KINDS as readonly string[]).includes(warehouseKindRaw)) {
      warehouseKind = warehouseKindRaw as WarehouseKind;
    } else {
      issues.push({
        path: `${path}.warehouseKind`,
        message: `must be one of ${WAREHOUSE_KINDS.join(', ')}`,
      });
    }
  }

  if (siteId === undefined || code === undefined || name === undefined || warehouseKind === undefined) {
    return undefined;
  }
  return { siteId, code, name, warehouseKind };
}

function parsePayload(value: unknown, issues: ValidationIssue[]): CreateDraftPayload | undefined {
  const path = '$.payload';
  const obj = requireObject(value, path, issues);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(obj, ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'], path, issues);

  let target: VersionedRef | undefined;
  if (obj['target'] !== undefined) {
    target = readVersionedRef(obj['target'], `${path}.target`, issues);
  }

  const fields = parseFields(obj['fields'], `${path}.fields`, issues);
  const sourceEvidenceRevisionIds = readUuidArrayField(obj, 'sourceEvidenceRevisionIds', path, issues, {
    required: true,
    minItems: 1,
    maxItems: 500,
  });
  const policyRevisionId = readStringField(obj, 'policyRevisionId', path, issues, {
    required: true,
    pattern: UUID_RE,
    patternMessage: 'must be a uuid',
  });

  if (fields === undefined || sourceEvidenceRevisionIds === undefined || policyRevisionId === undefined) {
    return undefined;
  }

  const payload: CreateDraftPayload = { fields, sourceEvidenceRevisionIds, policyRevisionId };
  if (target !== undefined) {
    payload.target = target;
  }
  return payload;
}

/* -------------------------------------------------------------- handler 层校验 */

export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  const issues: ValidationIssue[] = [];
  const root = requireObject(input, '$', issues);
  if (root === undefined) {
    throw new CommandError('INVALID_ARGUMENT', 'request body must be a JSON object', issues);
  }

  rejectUnknownKeys(
    root,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'approvalRef', 'dependencySnapshotId', 'payload'],
    '$',
    issues,
  );

  const schemaVersion = readStringField(root, 'schemaVersion', '$', issues, { required: true });
  if (schemaVersion !== undefined && schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readStringField(root, 'idempotencyKey', '$', issues, {
    required: true,
    minLength: 1,
    maxLength: 128,
  });

  const businessDate = readStringField(root, 'businessDate', '$', issues, { required: true });
  if (businessDate !== undefined && !isValidCalendarDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: 'must be a valid calendar date in YYYY-MM-DD format' });
  }

  const reason = readStringField(root, 'reason', '$', issues, { required: true, minLength: 1, maxLength: 2000 });

  const approvalRef = readStringField(root, 'approvalRef', '$', issues, {
    required: false,
    pattern: UUID_RE,
    patternMessage: 'must be a uuid',
  });
  const dependencySnapshotId = readStringField(root, 'dependencySnapshotId', '$', issues, {
    required: false,
    pattern: UUID_RE,
    patternMessage: 'must be a uuid',
  });

  let payload: CreateDraftPayload | undefined;
  if (root['payload'] === undefined) {
    issues.push({ path: '$.payload', message: 'is required' });
  } else {
    payload = parsePayload(root['payload'], issues);
  }

  if (
    issues.length > 0 ||
    schemaVersion !== SCHEMA_VERSION ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    payload === undefined
  ) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      'master.warehouse.createDraft request validation failed',
      issues,
    );
  }

  const request: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload,
  };
  if (approvalRef !== undefined) {
    request.approvalRef = approvalRef;
  }
  if (dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = dependencySnapshotId;
  }
  return request;
}

/* ------------------------------------------------------------------ repo 层 */

export interface WarehouseDraftRecord {
  draftId: string;
  draftVersion: number;
  changeKind: ChangeKind;
  idempotencyKey: string;
  fields: WarehouseDraftFields;
  target: VersionedRef | undefined;
  businessDate: string;
  reason: string;
  policyRevisionId: string;
  sourceEvidenceRevisionIds: string[];
  approvalRef: string | undefined;
  dependencySnapshotId: string | undefined;
  createdAt: string;
}

export interface CommandRecord {
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface WarehouseDraftRepo {
  findCommand(idempotencyKey: string): Promise<CommandRecord | undefined>;
  saveCommand(record: CommandRecord): Promise<void>;
  insertDraft(record: WarehouseDraftRecord): Promise<void>;
  findDraft(draftId: string): Promise<WarehouseDraftRecord | undefined>;
}

export class InMemoryWarehouseDraftRepo implements WarehouseDraftRepo {
  private readonly commands = new Map<string, CommandRecord>();
  private readonly drafts = new Map<string, WarehouseDraftRecord>();

  async findCommand(idempotencyKey: string): Promise<CommandRecord | undefined> {
    return this.commands.get(idempotencyKey);
  }

  async saveCommand(record: CommandRecord): Promise<void> {
    this.commands.set(record.idempotencyKey, record);
  }

  async insertDraft(record: WarehouseDraftRecord): Promise<void> {
    if (this.drafts.has(record.draftId)) {
      throw new CommandError('CONFLICT', `draft "${record.draftId}" already exists`);
    }
    this.drafts.set(record.draftId, record);
  }

  async findDraft(draftId: string): Promise<WarehouseDraftRecord | undefined> {
    return this.drafts.get(draftId);
  }
}

export const defaultWarehouseDraftRepo = new InMemoryWarehouseDraftRepo();

/* ------------------------------------------------------------------ service 层 */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`);
  return `{${parts.join(',')}}`;
}

function fingerprintOf(request: CreateDraftRequest): string {
  return stableStringify({
    businessDate: request.businessDate,
    reason: request.reason,
    approvalRef: request.approvalRef ?? null,
    dependencySnapshotId: request.dependencySnapshotId ?? null,
    payload: {
      target: request.payload.target ?? null,
      fields: request.payload.fields,
      sourceEvidenceRevisionIds: request.payload.sourceEvidenceRevisionIds,
      policyRevisionId: request.payload.policyRevisionId,
    },
  });
}

function withReplayed(response: CreateDraftResponse): CreateDraftResponse {
  return {
    status: response.status,
    receipt: {
      ...response.receipt,
      replayed: true,
      affectedObjects: response.receipt.affectedObjects.map((item) => ({ ...item })),
    },
    result: { ...response.result },
  };
}

export interface CreateDraftHandlerDeps {
  repo?: WarehouseDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function handleMasterWarehouseCreateDraft(
  input: unknown,
  deps: CreateDraftHandlerDeps = {},
): Promise<CreateDraftResponse> {
  const request = parseCreateDraftRequest(input);
  const repo = deps.repo ?? defaultWarehouseDraftRepo;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const fingerprint = fingerprintOf(request);
  const existing = await repo.findCommand(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new CommandError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request payload`,
      );
    }
    return withReplayed(existing.response);
  }

  const changeKind: ChangeKind = request.payload.target === undefined ? 'create' : 'amend';
  const draftId = newId();
  const receiptId = newId();
  const completedAt = now().toISOString();
  const draftVersion = 1;

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'draft',
      completedAt,
      replayed: false,
      affectedObjects: [{ objectType: DRAFT_OBJECT_TYPE, objectId: draftId, version: draftVersion }],
    },
    result: { draftId, draftVersion, changeKind },
  };

  await repo.insertDraft({
    draftId,
    draftVersion,
    changeKind,
    idempotencyKey: request.idempotencyKey,
    fields: {
      siteId: { ...request.payload.fields.siteId },
      code: request.payload.fields.code,
      name: request.payload.fields.name,
      warehouseKind: request.payload.fields.warehouseKind,
    },
    target: request.payload.target === undefined ? undefined : { ...request.payload.target },
    businessDate: request.businessDate,
    reason: request.reason,
    policyRevisionId: request.payload.policyRevisionId,
    sourceEvidenceRevisionIds: [...request.payload.sourceEvidenceRevisionIds],
    approvalRef: request.approvalRef,
    dependencySnapshotId: request.dependencySnapshotId,
    createdAt: completedAt,
  });

  await repo.saveCommand({ idempotencyKey: request.idempotencyKey, fingerprint, response });

  return response;
}

export default handleMasterWarehouseCreateDraft;
