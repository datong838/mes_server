import { createHash, randomUUID } from 'node:crypto';

/** 命令码常量（回执/审计的唯一标识）。 */
export const COMMAND_CODE = 'quality.samplingMethod.createDraft' as const;
/** 请求外层 schema 版本（冻结契约）。 */
export const REQUEST_SCHEMA_VERSION = 'u21-sampling-method.1' as const;
/** 草案 body 的 schema 版本（冻结契约）。 */
export const DRAFT_SCHEMA_VERSION = 'quality.sampling-method-draft.1' as const;
/** 草案类型标识。 */
export const DRAFT_TYPE = 'quality.samplingMethod' as const;

export type ValueKind = 'numeric' | 'text' | 'boolean' | 'evidence';

export const VALUE_KINDS: readonly ValueKind[] = Object.freeze([
  'numeric',
  'text',
  'boolean',
  'evidence',
]);

export interface InstrumentLine {
  clientLineKey: string;
  instrumentId: string;
  sortNo: number;
}

export interface SamplingMethodDraftBody {
  schemaVersion: typeof DRAFT_SCHEMA_VERSION;
  methodCode: string;
  methodName: string;
  baseMethodRevisionId: string | null;
  destructive: boolean;
  sharingAllowed: boolean;
  samplePieceUomId: string;
  applicableValueKinds: ValueKind[];
  windowPolicyCode: string;
  requiresInstrument: boolean;
  sopDocumentRevisionId: string;
  instruments: InstrumentLine[];
}

export interface CreateDraftRequest {
  schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: { body: SamplingMethodDraftBody };
}

export interface RevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'domain_draft';
  objectId: string;
  revisionRef: RevisionRef;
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

export interface DraftResult {
  draftId: string;
  draftVersion: string;
  draftRevisionId: string;
  contentDigest: string;
  draftType: typeof DRAFT_TYPE;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: DraftResult;
}

export type CommandErrorCode = 'INVALID_REQUEST' | 'IDEMPOTENCY_CONFLICT';

/** 命令层错误：携带稳定错误码 + HTTP 状态 + 结构化明细。 */
export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: CommandErrorCode,
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
];
const PAYLOAD_KEYS: readonly string[] = ['body'];
const BODY_KEYS: readonly string[] = [
  'schemaVersion',
  'methodCode',
  'methodName',
  'baseMethodRevisionId',
  'destructive',
  'sharingAllowed',
  'samplePieceUomId',
  'applicableValueKinds',
  'windowPolicyCode',
  'requiresInstrument',
  'sopDocumentRevisionId',
  'instruments',
];
const LINE_KEYS: readonly string[] = ['clientLineKey', 'instrumentId', 'sortNo'];

function fail(message: string, path: string): never {
  throw new CommandError('INVALID_REQUEST', message, 400, { path });
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${path} must be an object`, path);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(`${path}.${key} is not allowed`, `${path}.${key}`);
    }
  }
}

function assertRequiredKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  path: string,
): void {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      fail(`${path}.${key} is required`, `${path}.${key}`);
    }
  }
}

function readString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    fail(`${path} must be a string`, path);
  }
  if (value.length < min || value.length > max) {
    fail(`${path} length must be between ${min} and ${max}`, path);
  }
  return value;
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    fail(`${path} must be a boolean`, path);
  }
  return value;
}

function readUuid(value: unknown, path: string): string {
  const text = readString(value, path, 1, 64);
  if (!UUID_RE.test(text)) {
    fail(`${path} must be a uuid`, path);
  }
  return text;
}

function readInteger(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(`${path} must be an integer`, path);
  }
  if (value < min || value > max) {
    fail(`${path} must be between ${min} and ${max}`, path);
  }
  return value;
}

function readDate(value: unknown, path: string): string {
  const text = readString(value, path, 10, 10);
  if (!DATE_RE.test(text)) {
    fail(`${path} must be an ISO date (YYYY-MM-DD)`, path);
  }
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(5, 7));
  const day = Number(text.slice(8, 10));
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    fail(`${path} is not a real calendar date`, path);
  }
  return text;
}

function readValueKinds(value: unknown, path: string): ValueKind[] {
  if (!Array.isArray(value)) {
    fail(`${path} must be an array`, path);
  }
  if (value.length < 1 || value.length > 4) {
    fail(`${path} must contain between 1 and 4 items`, path);
  }
  const kinds: ValueKind[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const item = value[index];
    if (typeof item !== 'string' || !VALUE_KINDS.includes(item as ValueKind)) {
      fail(`${itemPath} must be one of numeric|text|boolean|evidence`, itemPath);
    }
    const kind = item as ValueKind;
    if (kinds.includes(kind)) {
      fail(`${path} must not contain duplicate items`, itemPath);
    }
    kinds.push(kind);
  }
  return kinds;
}

function readInstrumentLines(value: unknown, path: string): InstrumentLine[] {
  if (!Array.isArray(value)) {
    fail(`${path} must be an array`, path);
  }
  if (value.length > 1000) {
    fail(`${path} must contain at most 1000 items`, path);
  }
  const lines: InstrumentLine[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const raw = assertObject(value[index], itemPath);
    assertAllowedKeys(raw, LINE_KEYS, itemPath);
    assertRequiredKeys(raw, LINE_KEYS, itemPath);
    lines.push({
      clientLineKey: readString(raw.clientLineKey, `${itemPath}.clientLineKey`, 1, 128),
      instrumentId: readUuid(raw.instrumentId, `${itemPath}.instrumentId`),
      sortNo: readInteger(raw.sortNo, `${itemPath}.sortNo`, 1, 2147483647),
    });
  }
  return lines;
}

function validateDraftBody(raw: unknown): SamplingMethodDraftBody {
  const body = assertObject(raw, 'payload.body');
  assertAllowedKeys(body, BODY_KEYS, 'payload.body');
  assertRequiredKeys(body, BODY_KEYS, 'payload.body');

  if (body.schemaVersion !== DRAFT_SCHEMA_VERSION) {
    fail(
      `payload.body.schemaVersion must be "${DRAFT_SCHEMA_VERSION}"`,
      'payload.body.schemaVersion',
    );
  }

  const baseMethodRevisionId =
    body.baseMethodRevisionId === null
      ? null
      : readUuid(body.baseMethodRevisionId, 'payload.body.baseMethodRevisionId');

  const draft: SamplingMethodDraftBody = {
    schemaVersion: DRAFT_SCHEMA_VERSION,
    methodCode: readString(body.methodCode, 'payload.body.methodCode', 1, 64),
    methodName: readString(body.methodName, 'payload.body.methodName', 1, 200),
    baseMethodRevisionId,
    destructive: readBoolean(body.destructive, 'payload.body.destructive'),
    sharingAllowed: readBoolean(body.sharingAllowed, 'payload.body.sharingAllowed'),
    samplePieceUomId: readUuid(body.samplePieceUomId, 'payload.body.samplePieceUomId'),
    applicableValueKinds: readValueKinds(
      body.applicableValueKinds,
      'payload.body.applicableValueKinds',
    ),
    windowPolicyCode: readString(body.windowPolicyCode, 'payload.body.windowPolicyCode', 1, 64),
    requiresInstrument: readBoolean(body.requiresInstrument, 'payload.body.requiresInstrument'),
    sopDocumentRevisionId: readUuid(
      body.sopDocumentRevisionId,
      'payload.body.sopDocumentRevisionId',
    ),
    instruments: readInstrumentLines(body.instruments, 'payload.body.instruments'),
  };

  if (draft.destructive && draft.sharingAllowed) {
    fail(
      'payload.body.sharingAllowed must be false when destructive is true',
      'payload.body.sharingAllowed',
    );
  }
  if (draft.applicableValueKinds.includes('numeric') && !draft.requiresInstrument) {
    fail(
      'payload.body.requiresInstrument must be true when applicableValueKinds contains "numeric"',
      'payload.body.requiresInstrument',
    );
  }
  if (draft.requiresInstrument && draft.instruments.length < 1) {
    fail(
      'payload.body.instruments must contain at least 1 item when requiresInstrument is true',
      'payload.body.instruments',
    );
  }

  return draft;
}

/** 严格按冻结契约校验请求；不合法即抛 INVALID_REQUEST。 */
export function validateCreateDraftRequest(raw: unknown): CreateDraftRequest {
  const request = assertObject(raw, 'request');
  assertAllowedKeys(request, REQUEST_KEYS, 'request');
  assertRequiredKeys(request, REQUEST_KEYS, 'request');

  if (request.schemaVersion !== REQUEST_SCHEMA_VERSION) {
    fail(`schemaVersion must be "${REQUEST_SCHEMA_VERSION}"`, 'schemaVersion');
  }

  const idempotencyKey = readString(request.idempotencyKey, 'idempotencyKey', 1, 128);
  const businessDate = readDate(request.businessDate, 'businessDate');
  const reason = readString(request.reason, 'reason', 1, 2000);

  const payload = assertObject(request.payload, 'payload');
  assertAllowedKeys(payload, PAYLOAD_KEYS, 'payload');
  assertRequiredKeys(payload, PAYLOAD_KEYS, 'payload');

  const body = validateDraftBody(payload.body);

  return {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: { body },
  };
}

/* ------------------------------------------------------------------ */
/* 摘要计算                                                            */
/* ------------------------------------------------------------------ */

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${parts.join(',')}}`;
}

/** 内容摘要：按键排序后的规范化 JSON 取 sha256（hex）。 */
export function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ */
/* 数据访问（内存 repo）                                               */
/* ------------------------------------------------------------------ */

interface StoredCommand {
  requestDigest: string;
  response: CreateDraftResponse;
}

/** 幂等回执 + 草案存储；生产实现替换为 DB 事务，接口保持一致。 */
export class CreateDraftStore {
  private readonly commands = new Map<string, StoredCommand>();
  private readonly drafts = new Map<string, SamplingMethodDraftBody>();

  get size(): number {
    return this.drafts.size;
  }

  get commandCount(): number {
    return this.commands.size;
  }

  findCommand(commandKey: string): StoredCommand | undefined {
    return this.commands.get(commandKey);
  }

  saveCommand(commandKey: string, record: StoredCommand): void {
    this.commands.set(commandKey, record);
  }

  saveDraft(draftId: string, draft: SamplingMethodDraftBody): void {
    this.drafts.set(draftId, draft);
  }

  getDraft(draftId: string): SamplingMethodDraftBody | undefined {
    return this.drafts.get(draftId);
  }

  reset(): void {
    this.commands.clear();
    this.drafts.clear();
  }
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  store?: CreateDraftStore;
  now?: () => Date;
  newId?: () => string;
}

export type CreateDraftHandler = (raw: unknown) => Promise<CreateDraftResponse>;

/**
 * 命令 handler：校验 -> 幂等检查 -> 落库 -> 组装回执。
 * 幂等键 = commandCode + idempotencyKey；同键同内容重放，同键异内容 409。
 */
export function createCreateDraftHandler(deps: HandlerDeps = {}): CreateDraftHandler {
  const store = deps.store ?? new CreateDraftStore();
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  return async function handle(raw: unknown): Promise<CreateDraftResponse> {
    const request = validateCreateDraftRequest(raw);
    const requestDigest = digestOf(request.payload.body);
    const commandKey = `${COMMAND_CODE}::${request.idempotencyKey}`;

    const existing = store.findCommand(commandKey);
    if (existing !== undefined) {
      if (existing.requestDigest !== requestDigest) {
        throw new CommandError(
          'IDEMPOTENCY_CONFLICT',
          `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
          409,
          { idempotencyKey: request.idempotencyKey, commandCode: COMMAND_CODE },
        );
      }
      return {
        ...existing.response,
        receipt: { ...existing.response.receipt, replayed: true },
      };
    }

    const draftId = newId();
    const draftRevisionId = newId();
    const receiptId = newId();
    const completedAt = now().toISOString();
    const committedVersion = '1';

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
            objectType: 'domain_draft',
            objectId: draftId,
            revisionRef: { kind: 'cas', committedVersion },
          },
        ],
      },
      result: {
        draftId,
        draftVersion: committedVersion,
        draftRevisionId,
        contentDigest: requestDigest,
        draftType: DRAFT_TYPE,
      },
    };

    store.saveDraft(draftId, request.payload.body);
    store.saveCommand(commandKey, { requestDigest, response });

    return response;
  };
}
