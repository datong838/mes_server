/**
 * purchase.request.createDraft — M-purchase / purchase 域
 *
 * 分层职责:
 *  - handler : 入参校验(依据冻结的 request schema) + 编排
 *  - service : 领域守卫(数量严格>0、clientLineKey 唯一、用途枚举) + 幂等重放判定
 *  - repo    : 命令回执存储(内存实现，可替换为持久实现)
 *
 * 契约来源(只读):
 *  cloud/contracts/schemas/purchase.request.createDraft.request.schema.json
 *  cloud/contracts/schemas/purchase.request.createDraft.response.schema.json
 */
import { createHash, randomUUID } from 'node:crypto';

/* ------------------------------- 常量 ------------------------------- */

export const COMMAND_CODE = 'purchase.request.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const RESULT_KIND = 'draft' as const;

export const LIMITS = {
  idempotencyKey: 128,
  reason: 2000,
  clientLineKey: 2000,
  lines: 500,
  objectId: 200,
} as const;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;

const PURPOSES = ['production', 'maintenance', 'office', 'other'] as const;

const ALLOWED_TOP_LEVEL = new Set<string>([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);

const ALLOWED_PAYLOAD = new Set<string>(['site', 'requestedOn', 'lines']);

const ALLOWED_LINE = new Set<string>([
  'clientLineKey',
  'item',
  'purpose',
  'quantity',
  'neededOn',
  'productionOrder',
  'requestedSupplier',
  'requestedUnitPrice',
]);

/* ------------------------------ 错误码 ------------------------------ */

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'QUANTITY_NOT_POSITIVE'
  | 'DUPLICATE_LINE_KEY'
  | 'IDEMPOTENCY_KEY_CONFLICT';

const HTTP_STATUS: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  QUANTITY_NOT_POSITIVE: 422,
  DUPLICATE_LINE_KEY: 409,
  IDEMPOTENCY_KEY_CONFLICT: 409,
};

export interface Issue {
  path: string;
  message: string;
}

export class PurchaseRequestError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PurchaseRequestError';
    this.code = code;
    this.httpStatus = HTTP_STATUS[code];
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      httpStatus: this.httpStatus,
      message: this.message,
      details: this.details,
    };
  }
}

/* ------------------------------- 类型 ------------------------------- */

export type Purpose = (typeof PURPOSES)[number];

export interface ObjectRef {
  id: string;
  expectedVersion: number;
}

export interface Quantity {
  value: string;
  uomId: string;
}

export interface RequestLine {
  clientLineKey: string;
  item: ObjectRef;
  purpose: Purpose;
  quantity: Quantity;
  neededOn?: string;
  productionOrder?: ObjectRef;
  requestedSupplier?: ObjectRef;
  requestedUnitPrice?: string;
}

export interface CreateDraftPayload {
  site: ObjectRef;
  requestedOn: string;
  lines: RequestLine[];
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

export interface Receipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: typeof RESULT_KIND;
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CommandResult {
  draftId: string;
  draftVersion: number;
  state: 'draft';
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: Receipt;
  result: CommandResult;
}

/* ------------------------ 校验基础设施 ------------------------ */

class Issues {
  private readonly items: Issue[] = [];

  add(path: string, message: string): void {
    this.items.push({ path, message });
  }

  get length(): number {
    return this.items.length;
  }

  snapshot(): Issue[] {
    return this.items.map((item) => ({ path: item.path, message: item.message }));
  }
}

interface ReadStringOptions {
  required?: boolean;
  minLength?: number;
  maxLength?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function readString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: Issues,
  options: ReadStringOptions = {},
): string | undefined {
  const raw = source[key];
  if (raw === undefined || raw === null) {
    if (options.required === true) {
      issues.add(path, 'is required');
    }
    return undefined;
  }
  if (typeof raw !== 'string') {
    issues.add(path, 'must be a string');
    return undefined;
  }
  const minLength = options.minLength ?? 0;
  const maxLength = options.maxLength ?? Number.MAX_SAFE_INTEGER;
  if (raw.length < minLength) {
    issues.add(path, `must be at least ${minLength} characters`);
  }
  if (raw.length > maxLength) {
    issues.add(path, `must be at most ${maxLength} characters`);
  }
  return raw;
}

function readObjectRef(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: Issues,
  required: boolean,
): ObjectRef | undefined {
  const raw = source[key];
  if (raw === undefined || raw === null) {
    if (required) {
      issues.add(path, 'is required');
    }
    return undefined;
  }
  if (!isPlainObject(raw)) {
    issues.add(path, 'must be an object');
    return undefined;
  }
  for (const unknownKey of Object.keys(raw)) {
    if (unknownKey !== 'id' && unknownKey !== 'expectedVersion') {
      issues.add(`${path}.${unknownKey}`, 'additional property is not allowed');
    }
  }
  const id = readString(raw, 'id', `${path}.id`, issues, {
    required: true,
    minLength: 1,
    maxLength: LIMITS.objectId,
  });
  if (id !== undefined && !UUID_RE.test(id)) {
    issues.add(`${path}.id`, 'must be a uuid');
  }

  const versionRaw = raw['expectedVersion'];
  let expectedVersion: number | undefined;
  if (versionRaw === undefined || versionRaw === null) {
    issues.add(`${path}.expectedVersion`, 'is required');
  } else if (typeof versionRaw !== 'number' || !Number.isInteger(versionRaw) || versionRaw < 1) {
    issues.add(`${path}.expectedVersion`, 'must be an integer >= 1');
  } else {
    expectedVersion = versionRaw;
  }

  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function parseQuantity(raw: unknown, path: string, issues: Issues): Quantity | undefined {
  if (raw === undefined || raw === null) {
    issues.add(path, 'is required');
    return undefined;
  }
  if (!isPlainObject(raw)) {
    issues.add(path, 'must be an object');
    return undefined;
  }
  for (const unknownKey of Object.keys(raw)) {
    if (unknownKey !== 'value' && unknownKey !== 'uomId') {
      issues.add(`${path}.${unknownKey}`, 'additional property is not allowed');
    }
  }

  const value = readString(raw, 'value', `${path}.value`, issues, { required: true, minLength: 1, maxLength: 32 });
  if (value !== undefined && !DECIMAL_RE.test(value)) {
    issues.add(`${path}.value`, 'must be a decimal string with up to 6 fraction digits');
  }
  const uomId = readString(raw, 'uomId', `${path}.uomId`, issues, { required: true, minLength: 1, maxLength: 64 });
  if (uomId !== undefined && !UUID_RE.test(uomId)) {
    issues.add(`${path}.uomId`, 'must be a uuid');
  }

  if (value === undefined || uomId === undefined) {
    return undefined;
  }
  return { value, uomId };
}

function parseLine(raw: unknown, path: string, issues: Issues): RequestLine | undefined {
  if (!isPlainObject(raw)) {
    issues.add(path, 'must be an object');
    return undefined;
  }
  for (const unknownKey of Object.keys(raw)) {
    if (!ALLOWED_LINE.has(unknownKey)) {
      issues.add(`${path}.${unknownKey}`, 'additional property is not allowed');
    }
  }

  const clientLineKey = readString(raw, 'clientLineKey', `${path}.clientLineKey`, issues, {
    required: true,
    minLength: 1,
    maxLength: LIMITS.clientLineKey,
  });
  const item = readObjectRef(raw, 'item', `${path}.item`, issues, true);

  const purposeRaw = raw['purpose'];
  let purpose: Purpose | undefined;
  if (purposeRaw === undefined || purposeRaw === null) {
    issues.add(`${path}.purpose`, 'is required');
  } else if (typeof purposeRaw !== 'string') {
    issues.add(`${path}.purpose`, 'must be a string');
  } else if (!(PURPOSES as readonly string[]).includes(purposeRaw)) {
    issues.add(`${path}.purpose`, `must be one of ${PURPOSES.join('|')}`);
  } else {
    purpose = purposeRaw as Purpose;
  }

  const quantity = parseQuantity(raw['quantity'], `${path}.quantity`, issues);

  const neededOn = readString(raw, 'neededOn', `${path}.neededOn`, issues, { minLength: 1, maxLength: 32 });
  if (neededOn !== undefined && !isIsoDate(neededOn)) {
    issues.add(`${path}.neededOn`, 'must be an ISO date (YYYY-MM-DD)');
  }

  const productionOrder = readObjectRef(raw, 'productionOrder', `${path}.productionOrder`, issues, false);
  const requestedSupplier = readObjectRef(raw, 'requestedSupplier', `${path}.requestedSupplier`, issues, false);

  const requestedUnitPrice = readString(raw, 'requestedUnitPrice', `${path}.requestedUnitPrice`, issues, {
    minLength: 1,
    maxLength: 32,
  });
  if (requestedUnitPrice !== undefined && !DECIMAL_RE.test(requestedUnitPrice)) {
    issues.add(`${path}.requestedUnitPrice`, 'must be a decimal string with up to 6 fraction digits');
  }

  if (clientLineKey === undefined || item === undefined || purpose === undefined || quantity === undefined) {
    return undefined;
  }

  return {
    clientLineKey,
    item,
    purpose,
    quantity,
    ...(neededOn !== undefined ? { neededOn } : {}),
    ...(productionOrder !== undefined ? { productionOrder } : {}),
    ...(requestedSupplier !== undefined ? { requestedSupplier } : {}),
    ...(requestedUnitPrice !== undefined ? { requestedUnitPrice } : {}),
  };
}

function parseLines(raw: unknown, issues: Issues): RequestLine[] | undefined {
  if (raw === undefined || raw === null) {
    issues.add('payload.lines', 'is required');
    return undefined;
  }
  if (!Array.isArray(raw)) {
    issues.add('payload.lines', 'must be an array');
    return undefined;
  }
  if (raw.length < 1) {
    issues.add('payload.lines', 'must contain at least 1 line');
  }
  if (raw.length > LIMITS.lines) {
    issues.add('payload.lines', `must contain at most ${LIMITS.lines} lines`);
  }

  const lines: RequestLine[] = [];
  raw.forEach((entry, index) => {
    const parsed = parseLine(entry, `payload.lines[${index}]`, issues);
    if (parsed !== undefined) {
      lines.push(parsed);
    }
  });
  return lines;
}

function parsePayload(raw: unknown, issues: Issues): CreateDraftPayload | undefined {
  if (raw === undefined || raw === null) {
    issues.add('payload', 'is required');
    return undefined;
  }
  if (!isPlainObject(raw)) {
    issues.add('payload', 'must be an object');
    return undefined;
  }
  for (const unknownKey of Object.keys(raw)) {
    if (!ALLOWED_PAYLOAD.has(unknownKey)) {
      issues.add(`payload.${unknownKey}`, 'additional property is not allowed');
    }
  }

  const site = readObjectRef(raw, 'site', 'payload.site', issues, true);
  const requestedOn = readString(raw, 'requestedOn', 'payload.requestedOn', issues, {
    required: true,
    minLength: 1,
    maxLength: 32,
  });
  if (requestedOn !== undefined && !isIsoDate(requestedOn)) {
    issues.add('payload.requestedOn', 'must be an ISO date (YYYY-MM-DD)');
  }
  const lines = parseLines(raw['lines'], issues);

  if (site === undefined || requestedOn === undefined || lines === undefined) {
    return undefined;
  }
  return { site, requestedOn, lines };
}

function parseRequest(input: unknown, issues: Issues): CreateDraftRequest | undefined {
  if (!isPlainObject(input)) {
    issues.add('$', 'must be an object');
    return undefined;
  }
  for (const unknownKey of Object.keys(input)) {
    if (!ALLOWED_TOP_LEVEL.has(unknownKey)) {
      issues.add(unknownKey, 'additional property is not allowed');
    }
  }

  const schemaVersion = readString(input, 'schemaVersion', 'schemaVersion', issues, {
    required: true,
    minLength: 1,
    maxLength: 64,
  });
  if (schemaVersion !== undefined && schemaVersion !== SCHEMA_VERSION) {
    issues.add('schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = readString(input, 'idempotencyKey', 'idempotencyKey', issues, {
    required: true,
    minLength: 1,
    maxLength: LIMITS.idempotencyKey,
  });

  const businessDate = readString(input, 'businessDate', 'businessDate', issues, {
    required: true,
    minLength: 1,
    maxLength: 32,
  });
  if (businessDate !== undefined && !isIsoDate(businessDate)) {
    issues.add('businessDate', 'must be an ISO date (YYYY-MM-DD)');
  }

  const reason = readString(input, 'reason', 'reason', issues, {
    required: true,
    minLength: 1,
    maxLength: LIMITS.reason,
  });

  const approvalRef = readString(input, 'approvalRef', 'approvalRef', issues, { minLength: 1, maxLength: 64 });
  if (approvalRef !== undefined && !UUID_RE.test(approvalRef)) {
    issues.add('approvalRef', 'must be a uuid');
  }

  const dependencySnapshotId = readString(input, 'dependencySnapshotId', 'dependencySnapshotId', issues, {
    minLength: 1,
    maxLength: 64,
  });
  if (dependencySnapshotId !== undefined && !UUID_RE.test(dependencySnapshotId)) {
    issues.add('dependencySnapshotId', 'must be a uuid');
  }

  const payload = parsePayload(input['payload'], issues);

  if (
    schemaVersion === undefined ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    payload === undefined
  ) {
    return undefined;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload,
    ...(approvalRef !== undefined ? { approvalRef } : {}),
    ...(dependencySnapshotId !== undefined ? { dependencySnapshotId } : {}),
  };
}

/** 严格按冻结 request schema 校验；失败抛 VALIDATION_FAILED(400) 并携带逐字段 issues。 */
export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  const issues = new Issues();
  const request = parseRequest(input, issues);
  if (request === undefined || issues.length > 0) {
    throw new PurchaseRequestError(
      'VALIDATION_FAILED',
      'request does not satisfy purchase.request.createDraft.request.schema.json',
      { issues: issues.snapshot() },
    );
  }
  return request;
}

/* ------------------------------ repo 层 ------------------------------ */

export interface StoredCommand {
  receipt: Receipt;
  result: CommandResult;
  requestHash: string;
}

export interface DraftStore {
  find(idempotencyKey: string): StoredCommand | undefined;
  save(idempotencyKey: string, command: StoredCommand): void;
}

export class InMemoryDraftStore implements DraftStore {
  private readonly commands = new Map<string, StoredCommand>();

  find(idempotencyKey: string): StoredCommand | undefined {
    return this.commands.get(idempotencyKey);
  }

  save(idempotencyKey: string, command: StoredCommand): void {
    this.commands.set(idempotencyKey, command);
  }

  get size(): number {
    return this.commands.size;
  }
}

/* ---------------------------- service 层 ---------------------------- */

function fingerprint(request: CreateDraftRequest): string {
  return createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex');
}

function assertUniqueLineKeys(lines: RequestLine[]): void {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const line of lines) {
    if (seen.has(line.clientLineKey)) {
      if (!duplicates.includes(line.clientLineKey)) {
        duplicates.push(line.clientLineKey);
      }
    } else {
      seen.add(line.clientLineKey);
    }
  }
  if (duplicates.length > 0) {
    throw new PurchaseRequestError('DUPLICATE_LINE_KEY', 'payload.lines contains duplicate clientLineKey', {
      duplicates,
    });
  }
}

function assertPositiveQuantities(lines: RequestLine[]): void {
  const offenders: Array<{ clientLineKey: string; value: string }> = [];
  for (const line of lines) {
    const numeric = Number(line.quantity.value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      offenders.push({ clientLineKey: line.clientLineKey, value: line.quantity.value });
    }
  }
  if (offenders.length > 0) {
    throw new PurchaseRequestError('QUANTITY_NOT_POSITIVE', 'quantity.value must be strictly greater than 0', {
      offenders,
    });
  }
}

/** 业务执行：幂等重放优先，其次领域守卫，最后落盘草稿。 */
export function executeCreateDraft(request: CreateDraftRequest, deps: HandlerDeps): CreateDraftResponse {
  const requestHash = fingerprint(request);

  const existing = deps.store.find(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.requestHash !== requestHash) {
      throw new PurchaseRequestError(
        'IDEMPOTENCY_KEY_CONFLICT',
        'idempotencyKey was already used with a different request payload',
        { idempotencyKey: request.idempotencyKey, receiptId: existing.receipt.receiptId },
      );
    }
    return {
      status: 'completed',
      receipt: { ...existing.receipt, replayed: true },
      result: { ...existing.result },
    };
  }

  assertUniqueLineKeys(request.payload.lines);
  assertPositiveQuantities(request.payload.lines);

  const draftId = deps.newId();
  const draftVersion = 1;
  const receipt: Receipt = {
    receiptId: deps.newId(),
    commandCode: COMMAND_CODE,
    idempotencyKey: request.idempotencyKey,
    resultKind: RESULT_KIND,
    completedAt: deps.now().toISOString(),
    replayed: false,
    affectedObjects: [
      { objectType: 'purchase.request.draft', objectId: draftId, version: draftVersion },
    ],
  };
  const result: CommandResult = { draftId, draftVersion, state: 'draft' };

  deps.store.save(request.idempotencyKey, { receipt, result, requestHash });

  return { status: 'completed', receipt, result };
}

/* ---------------------------- handler 层 ---------------------------- */

export interface HandlerDeps {
  store: DraftStore;
  now: () => Date;
  newId: () => string;
}

export function createDefaultDeps(): HandlerDeps {
  return {
    store: new InMemoryDraftStore(),
    now: () => new Date(),
    newId: () => randomUUID(),
  };
}

const DEFAULT_DEPS: HandlerDeps = createDefaultDeps();

function resolveDeps(override?: Partial<HandlerDeps>): HandlerDeps {
  return {
    store: override?.store ?? DEFAULT_DEPS.store,
    now: override?.now ?? DEFAULT_DEPS.now,
    newId: override?.newId ?? DEFAULT_DEPS.newId,
  };
}

/** 入口：入参校验 → 编排 service。 */
export async function createDraft(
  input: unknown,
  deps: Partial<HandlerDeps> = {},
): Promise<CreateDraftResponse> {
  const resolved = resolveDeps(deps);
  const request = validateCreateDraftRequest(input);
  return executeCreateDraft(request, resolved);
}

export const handler = createDraft;
export const createDraftHandler = createDraft;
