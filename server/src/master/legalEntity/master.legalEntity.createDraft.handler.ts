/**
 * M-master / master.legalEntity.createDraft
 *
 * 单文件内分层（职责边界清晰）：
 *  - handler: validateCreateDraftRequest（入参校验 + 契约校验）+ handleCreateDraft（编排/错误码）
 *  - service: createLegalEntityDraft（业务规则、幂等重放、回执组装）
 *  - repo   : LegalEntityDraftRepo / InMemoryLegalEntityDraftRepo（数据访问）
 *
 * 契约来源（冻结，只读）：
 *  cloud/contracts/schemas/master.legalEntity.createDraft.request.schema.json
 *  cloud/contracts/schemas/master.legalEntity.createDraft.response.schema.json
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'master.legalEntity.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

export type JsonObject = Record<string, unknown>;

export type ChangeKind = 'create' | 'amend';

export interface LegalEntityFields {
  code: string;
  name: string;
  taxId?: string;
  functionalCurrency: string;
}

export interface DraftTarget {
  id: string;
  expectedVersion: number;
}

export interface CreateDraftPayload {
  target?: DraftTarget;
  fields: LegalEntityFields;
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

/* ------------------------------------------------------------------ *
 * 错误码
 * ------------------------------------------------------------------ */

export type CommandErrorCode = 'VALIDATION_FAILED' | 'IDEMPOTENCY_CONFLICT';

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly httpStatus: number;
  readonly details: JsonObject;

  constructor(code: CommandErrorCode, httpStatus: number, message: string, details: JsonObject = {}) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    Object.setPrototypeOf(this, CommandError.prototype);
  }
}

/* ------------------------------------------------------------------ *
 * 校验基础工具
 * ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const ROOT_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;

const PAYLOAD_KEYS = ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'] as const;
const TARGET_KEYS = ['id', 'expectedVersion'] as const;
const FIELD_KEYS = ['code', 'name', 'taxId', 'functionalCurrency'] as const;

interface StringRule {
  minLength: number;
  maxLength: number;
}

function fail(path: string, message: string): never {
  throw new CommandError('VALIDATION_FAILED', 400, `${path}: ${message}`, { path });
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, path: string): JsonObject {
  if (!isPlainObject(value)) {
    fail(path, 'must be an object');
  }
  return value;
}

function assertNoExtraKeys(obj: JsonObject, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(`${path}/${key}`, 'is not allowed by the frozen contract (additionalProperties: false)');
    }
  }
}

function readRequiredString(obj: JsonObject, key: string, path: string, rule: StringRule): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    fail(`${path}/${key}`, 'must be a string');
  }
  if (value.length < rule.minLength || value.length > rule.maxLength) {
    fail(`${path}/${key}`, `length must be between ${rule.minLength} and ${rule.maxLength}`);
  }
  return value;
}

function readOptionalString(obj: JsonObject, key: string, path: string, rule: StringRule): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    fail(`${path}/${key}`, 'must be a string');
  }
  if (value.length < rule.minLength || value.length > rule.maxLength) {
    fail(`${path}/${key}`, `length must be between ${rule.minLength} and ${rule.maxLength}`);
  }
  return value;
}

function readUuidField(obj: JsonObject, key: string, path: string): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    fail(`${path}/${key}`, 'must be a UUID string');
  }
  if (!UUID_RE.test(value)) {
    fail(`${path}/${key}`, 'must be a UUID');
  }
  return value;
}

function readOptionalUuidField(obj: JsonObject, key: string, path: string): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    fail(`${path}/${key}`, 'must be a UUID string');
  }
  if (!UUID_RE.test(value)) {
    fail(`${path}/${key}`, 'must be a UUID');
  }
  return value;
}

function isCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

/* ------------------------------------------------------------------ *
 * handler 层：入参校验（严格按冻结契约）
 * ------------------------------------------------------------------ */

export function validateCreateDraftRequest(raw: unknown): CreateDraftRequest {
  const root = requireObject(raw, '#');
  assertNoExtraKeys(root, ROOT_KEYS, '#');

  if (root['schemaVersion'] !== SCHEMA_VERSION) {
    fail('#/schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = readRequiredString(root, 'idempotencyKey', '#', { minLength: 1, maxLength: 128 });
  const businessDate = readRequiredString(root, 'businessDate', '#', { minLength: 10, maxLength: 10 });
  if (!DATE_RE.test(businessDate) || !isCalendarDate(businessDate)) {
    fail('#/businessDate', 'must be a valid ISO date (YYYY-MM-DD)');
  }
  const reason = readRequiredString(root, 'reason', '#', { minLength: 1, maxLength: 2000 });
  const approvalRef = readOptionalUuidField(root, 'approvalRef', '#');
  const dependencySnapshotId = readOptionalUuidField(root, 'dependencySnapshotId', '#');

  const payloadRaw = requireObject(root['payload'], '#/payload');
  assertNoExtraKeys(payloadRaw, PAYLOAD_KEYS, '#/payload');

  let target: DraftTarget | undefined;
  const targetRaw = payloadRaw['target'];
  if (targetRaw !== undefined) {
    const targetObj = requireObject(targetRaw, '#/payload/target');
    assertNoExtraKeys(targetObj, TARGET_KEYS, '#/payload/target');
    const targetId = readUuidField(targetObj, 'id', '#/payload/target');
    const expectedVersionRaw = targetObj['expectedVersion'];
    if (typeof expectedVersionRaw !== 'number' || !Number.isInteger(expectedVersionRaw) || expectedVersionRaw < 1) {
      fail('#/payload/target/expectedVersion', 'must be an integer >= 1');
    }
    target = { id: targetId, expectedVersion: expectedVersionRaw };
  }

  const fieldsRaw = requireObject(payloadRaw['fields'], '#/payload/fields');
  assertNoExtraKeys(fieldsRaw, FIELD_KEYS, '#/payload/fields');
  const code = readRequiredString(fieldsRaw, 'code', '#/payload/fields', { minLength: 1, maxLength: 2000 });
  const name = readRequiredString(fieldsRaw, 'name', '#/payload/fields', { minLength: 1, maxLength: 2000 });
  const taxId = readOptionalString(fieldsRaw, 'taxId', '#/payload/fields', { minLength: 1, maxLength: 2000 });
  const functionalCurrency = readRequiredString(fieldsRaw, 'functionalCurrency', '#/payload/fields', {
    minLength: 3,
    maxLength: 3,
  });
  if (!CURRENCY_RE.test(functionalCurrency)) {
    fail('#/payload/fields/functionalCurrency', 'must match ^[A-Z]{3}$ (enabled currency code)');
  }

  const fields: LegalEntityFields = { code, name, functionalCurrency };
  if (taxId !== undefined) {
    fields.taxId = taxId;
  }

  const evidenceRaw: unknown = payloadRaw['sourceEvidenceRevisionIds'];
  if (!Array.isArray(evidenceRaw)) {
    fail('#/payload/sourceEvidenceRevisionIds', 'must be an array');
  }
  const evidenceItems = evidenceRaw as unknown[];
  if (evidenceItems.length < 1 || evidenceItems.length > 500) {
    fail('#/payload/sourceEvidenceRevisionIds', 'must contain between 1 and 500 items');
  }
  const sourceEvidenceRevisionIds = evidenceItems.map((item: unknown, index: number) => {
    if (typeof item !== 'string' || !UUID_RE.test(item)) {
      fail(`#/payload/sourceEvidenceRevisionIds/${index}`, 'must be a UUID');
    }
    return item;
  });

  const policyRevisionId = readUuidField(payloadRaw, 'policyRevisionId', '#/payload');

  const payload: CreateDraftPayload = { fields, sourceEvidenceRevisionIds, policyRevisionId };
  if (target !== undefined) {
    payload.target = target;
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

/* ------------------------------------------------------------------ *
 * repo 层：数据访问（内存实现，可替换为真实持久化）
 * ------------------------------------------------------------------ */

export interface DraftRecord {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
  readonly code: string;
  readonly name: string;
  readonly functionalCurrency: string;
  readonly businessDate: string;
  readonly policyRevisionId: string;
  readonly createdAt: string;
}

export interface StoredCommandRecord {
  readonly requestHash: string;
  readonly response: CreateDraftResponse;
}

export interface LegalEntityDraftRepo {
  findCommand(idempotencyKey: string): Promise<StoredCommandRecord | undefined>;
  saveCommand(idempotencyKey: string, record: StoredCommandRecord): Promise<void>;
  insertDraft(record: DraftRecord): Promise<void>;
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
  countDrafts(): Promise<number>;
}

export class InMemoryLegalEntityDraftRepo implements LegalEntityDraftRepo {
  private readonly commands = new Map<string, StoredCommandRecord>();
  private readonly drafts = new Map<string, DraftRecord>();

  async findCommand(idempotencyKey: string): Promise<StoredCommandRecord | undefined> {
    return this.commands.get(idempotencyKey);
  }

  async saveCommand(idempotencyKey: string, record: StoredCommandRecord): Promise<void> {
    this.commands.set(idempotencyKey, record);
  }

  async insertDraft(record: DraftRecord): Promise<void> {
    this.drafts.set(record.draftId, record);
  }

  async findDraft(draftId: string): Promise<DraftRecord | undefined> {
    return this.drafts.get(draftId);
  }

  async countDrafts(): Promise<number> {
    return this.drafts.size;
  }
}

/* ------------------------------------------------------------------ *
 * service 层：业务规则 + 幂等
 * ------------------------------------------------------------------ */

export interface HandlerDeps {
  repo: LegalEntityDraftRepo;
  clock: () => Date;
  newId: () => string;
}

export function createHandlerDeps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  return {
    repo: overrides.repo ?? new InMemoryLegalEntityDraftRepo(),
    clock: overrides.clock ?? (() => new Date()),
    newId: overrides.newId ?? (() => randomUUID()),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as JsonObject;
  const entries = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
  return `{${entries.join(',')}}`;
}

export function hashRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

export async function createLegalEntityDraft(
  request: CreateDraftRequest,
  deps: HandlerDeps,
): Promise<CreateDraftResponse> {
  const requestHash = hashRequest(request);
  const existing = await deps.repo.findCommand(request.idempotencyKey);

  if (existing !== undefined) {
    if (existing.requestHash !== requestHash) {
      throw new CommandError(
        'IDEMPOTENCY_CONFLICT',
        409,
        'idempotencyKey has already been used with a different request payload',
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return {
      status: 'completed',
      receipt: { ...existing.response.receipt, replayed: true },
      result: { ...existing.response.result },
    };
  }

  const target = request.payload.target;
  const changeKind: ChangeKind = target === undefined ? 'create' : 'amend';
  const draftVersion = target === undefined ? 1 : target.expectedVersion + 1;
  const draftId = deps.newId();
  const receiptId = deps.newId();
  const completedAt = deps.clock().toISOString();

  await deps.repo.insertDraft({
    draftId,
    draftVersion,
    changeKind,
    code: request.payload.fields.code,
    name: request.payload.fields.name,
    functionalCurrency: request.payload.fields.functionalCurrency,
    businessDate: request.businessDate,
    policyRevisionId: request.payload.policyRevisionId,
    createdAt: completedAt,
  });

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'draft',
      completedAt,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'master.legalEntityDraft',
          objectId: draftId,
          version: draftVersion,
        },
      ],
    },
    result: { draftId, draftVersion, changeKind },
  };

  await deps.repo.saveCommand(request.idempotencyKey, { requestHash, response });
  return response;
}

/* ------------------------------------------------------------------ *
 * handler 层：编排入口
 * ------------------------------------------------------------------ */

export async function handleCreateDraft(
  raw: unknown,
  deps: HandlerDeps = createHandlerDeps(),
): Promise<CreateDraftResponse> {
  const request = validateCreateDraftRequest(raw);
  return createLegalEntityDraft(request, deps);
}

export default handleCreateDraft;
