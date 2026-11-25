import { createHash, randomUUID } from 'node:crypto';

/** 命令码（与冻结契约 receipt.commandCode 常量一致） */
export const COMMAND_CODE = 'rule.wageSharing.createDraft' as const;
/** 请求 schemaVersion（冻结） */
export const REQUEST_SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
/** receipt.resultKind（冻结） */
export const RESULT_KIND = 'native_rule_authored' as const;

const BIGINT_MAX = 9223372036854775807n;

const BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const UNIT_RATE_PATTERN = /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})?$/;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/;

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
]);
const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
]);
const DEFINITION_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);
const UUID_REF_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export type RuleErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_SCHEMA_VERSION'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'INVALID_BUSINESS_DATE'
  | 'INVALID_REASON'
  | 'INVALID_PAYLOAD'
  | 'INVALID_DEFINITION'
  | 'INVALID_PARAMETERS'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT';

export interface CommandError {
  code: RuleErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: CommandError };

export type ProductionBasis = 'first_accepted' | 'rework_accepted' | 'explicit_task_class';
export type SharingMode = 'equal' | 'approved_weights' | 'actual_minutes';

const PRODUCTION_BASIS_VALUES: readonly ProductionBasis[] = [
  'first_accepted',
  'rework_accepted',
  'explicit_task_class',
];
const SHARING_MODE_VALUES: readonly SharingMode[] = ['equal', 'approved_weights', 'actual_minutes'];

/** 业务对象引用（version 为读取时 integer 版本） */
export interface UuidRef {
  id: string;
  expectedVersion: number;
}

/** CAS 引用（expectedVersion 为十进制 BIGINT 字符串，禁止 JS number） */
export interface CasRef {
  id: string;
  expectedVersion: string;
}

export interface WageSharingParameters {
  unitRate: string;
  currencyCode: string;
  payUom: UuidRef;
  productionBasis: ProductionBasis;
  sharing: SharingMode;
  weightPolicyRevision?: UuidRef;
  minimumQualificationRevision?: UuidRef;
}

/** 校验通过后的规范化命令 */
export interface NormalizedCommand {
  schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  definition: CasRef;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters: WageSharingParameters;
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: { kind: 'cas'; committedVersion: string };
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: { ruleRevisionId: string; ruleVersion: string };
}

export type CommandResult =
  | { ok: true; status: 200; body: CreateDraftResponse }
  | { ok: false; status: 400 | 409; error: CommandError };

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function fail(
  code: RuleErrorCode,
  message: string,
  details?: Record<string, unknown>,
): { ok: false; error: CommandError } {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCalendarDate(value: string): boolean {
  const match = BUSINESS_DATE_PATTERN.exec(value);
  if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

function isPositiveBigintString(value: unknown): value is string {
  return typeof value === 'string' && BIGINT_PATTERN.test(value) && BigInt(value) <= BIGINT_MAX;
}

/** 生成契约要求的 completedAt：6 位微秒 + Z */
export function formatDateTime(input: Date): string {
  const iso = input.toISOString();
  const match = DATE_TIME_PATTERN.exec(iso);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw new Error(`cannot format timestamp as contract date-time: ${iso}`);
  }
  return `${match[1]}.${match[2]}000Z`;
}

/** 稳定序列化，用于幂等指纹（key 顺序无关） */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}

function fingerprintOf(command: NormalizedCommand): string {
  return createHash('sha256').update(stableStringify(command)).digest('hex');
}

function incrementVersion(expectedVersion: string): string | undefined {
  const next = BigInt(expectedVersion) + 1n;
  if (next > BIGINT_MAX) return undefined;
  return next.toString();
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function parseUuidRef(
  raw: unknown,
  field: string,
  code: RuleErrorCode,
): ParseResult<UuidRef> {
  if (!isPlainObject(raw)) {
    return fail(code, `${field} must be an object`, { field });
  }
  const unknownKeys = Object.keys(raw).filter((key) => !UUID_REF_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return fail(code, `${field} contains unknown properties`, { field, unknownKeys });
  }
  const id = raw.id;
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    return fail(code, `${field}.id must be a uuid`, { field: `${field}.id` });
  }
  const expectedVersion = raw.expectedVersion;
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion > Number.MAX_SAFE_INTEGER
  ) {
    return fail(code, `${field}.expectedVersion must be an integer >= 1`, { field: `${field}.expectedVersion` });
  }
  return { ok: true, value: { id, expectedVersion } };
}

function parseParameters(raw: unknown): ParseResult<WageSharingParameters> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_PARAMETERS', 'payload.parameters must be an object', { field: 'parameters' });
  }

  const unitRate = raw.unitRate;
  if (typeof unitRate !== 'string' || !UNIT_RATE_PATTERN.test(unitRate)) {
    return fail('INVALID_PARAMETERS', 'payload.parameters.unitRate must be a numeric(20,4) decimal string', {
      field: 'parameters.unitRate',
    });
  }

  const currencyCode = raw.currencyCode;
  if (typeof currencyCode !== 'string' || !CURRENCY_CODE_PATTERN.test(currencyCode)) {
    return fail('INVALID_PARAMETERS', 'payload.parameters.currencyCode must be a 3-letter uppercase currency code', {
      field: 'parameters.currencyCode',
    });
  }

  const payUomParsed = parseUuidRef(raw.payUom, 'payload.parameters.payUom', 'INVALID_PARAMETERS');
  if (!payUomParsed.ok) {
    return { ok: false, error: payUomParsed.error };
  }

  const productionBasis = raw.productionBasis;
  if (
    typeof productionBasis !== 'string' ||
    !PRODUCTION_BASIS_VALUES.includes(productionBasis as ProductionBasis)
  ) {
    return fail('INVALID_PARAMETERS', 'payload.parameters.productionBasis is not an allowed enum value', {
      field: 'parameters.productionBasis',
      allowed: [...PRODUCTION_BASIS_VALUES],
    });
  }

  const sharing = raw.sharing;
  if (typeof sharing !== 'string' || !SHARING_MODE_VALUES.includes(sharing as SharingMode)) {
    return fail('INVALID_PARAMETERS', 'payload.parameters.sharing is not an allowed enum value', {
      field: 'parameters.sharing',
      allowed: [...SHARING_MODE_VALUES],
    });
  }

  const parameters: WageSharingParameters = {
    unitRate,
    currencyCode,
    payUom: payUomParsed.value,
    productionBasis: productionBasis as ProductionBasis,
    sharing: sharing as SharingMode,
  };

  if (raw.weightPolicyRevision !== undefined) {
    const parsed = parseUuidRef(
      raw.weightPolicyRevision,
      'payload.parameters.weightPolicyRevision',
      'INVALID_PARAMETERS',
    );
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    parameters.weightPolicyRevision = parsed.value;
  } else if (parameters.sharing === 'approved_weights') {
    return fail(
      'INVALID_PARAMETERS',
      'payload.parameters.weightPolicyRevision is required when sharing is "approved_weights"',
      { field: 'parameters.weightPolicyRevision' },
    );
  }

  if (raw.minimumQualificationRevision !== undefined) {
    const parsed = parseUuidRef(
      raw.minimumQualificationRevision,
      'payload.parameters.minimumQualificationRevision',
      'INVALID_PARAMETERS',
    );
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    parameters.minimumQualificationRevision = parsed.value;
  }

  return { ok: true, value: parameters };
}

/** 冻结契约的入参校验：handler 层负责，失败即返回明确错误码 */
export function parseCreateDraftRequest(raw: unknown): ParseResult<NormalizedCommand> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_REQUEST', 'request body must be a JSON object');
  }

  const unknownTopLevel = Object.keys(raw).filter((key) => !TOP_LEVEL_KEYS.has(key));
  if (unknownTopLevel.length > 0) {
    return fail('INVALID_REQUEST', 'request contains unknown properties', { unknownKeys: unknownTopLevel });
  }

  if (raw.schemaVersion !== REQUEST_SCHEMA_VERSION) {
    return fail('INVALID_SCHEMA_VERSION', `schemaVersion must be "${REQUEST_SCHEMA_VERSION}"`, {
      field: 'schemaVersion',
    });
  }

  const idempotencyKey = raw.idempotencyKey;
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    return fail('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey must be a string of 1..128 characters', {
      field: 'idempotencyKey',
    });
  }

  const businessDate = raw.businessDate;
  if (typeof businessDate !== 'string' || !isCalendarDate(businessDate)) {
    return fail('INVALID_BUSINESS_DATE', 'businessDate must be a valid YYYY-MM-DD calendar date', {
      field: 'businessDate',
    });
  }

  const reason = raw.reason;
  if (typeof reason !== 'string' || reason.length < 1 || reason.length > 2000) {
    return fail('INVALID_REASON', 'reason must be a string of 1..2000 characters', { field: 'reason' });
  }

  const payload = raw.payload;
  if (!isPlainObject(payload)) {
    return fail('INVALID_PAYLOAD', 'payload must be an object', { field: 'payload' });
  }
  const unknownPayloadKeys = Object.keys(payload).filter((key) => !PAYLOAD_KEYS.has(key));
  if (unknownPayloadKeys.length > 0) {
    return fail('INVALID_PAYLOAD', 'payload contains unknown properties', { unknownKeys: unknownPayloadKeys });
  }
  if (payload.parameterFamily !== 'wageSharing') {
    return fail('INVALID_PAYLOAD', 'payload.parameterFamily must be "wageSharing"', {
      field: 'payload.parameterFamily',
    });
  }

  const definition = payload.definition;
  if (!isPlainObject(definition)) {
    return fail('INVALID_DEFINITION', 'payload.definition must be an object', { field: 'payload.definition' });
  }
  const unknownDefinitionKeys = Object.keys(definition).filter((key) => !DEFINITION_KEYS.has(key));
  if (unknownDefinitionKeys.length > 0) {
    return fail('INVALID_DEFINITION', 'payload.definition contains unknown properties', {
      unknownKeys: unknownDefinitionKeys,
    });
  }
  const definitionId = definition.id;
  if (typeof definitionId !== 'string' || !UUID_PATTERN.test(definitionId)) {
    return fail('INVALID_DEFINITION', 'payload.definition.id must be a uuid', { field: 'payload.definition.id' });
  }
  const expectedVersion = definition.expectedVersion;
  if (!isPositiveBigintString(expectedVersion)) {
    return fail(
      'INVALID_DEFINITION',
      'payload.definition.expectedVersion must be a positive BIGINT decimal string',
      { field: 'payload.definition.expectedVersion' },
    );
  }

  let profileAdoptionId: string | undefined;
  if (payload.profileAdoptionId !== undefined) {
    if (typeof payload.profileAdoptionId !== 'string' || !UUID_PATTERN.test(payload.profileAdoptionId)) {
      return fail('INVALID_PAYLOAD', 'payload.profileAdoptionId must be a uuid', {
        field: 'payload.profileAdoptionId',
      });
    }
    profileAdoptionId = payload.profileAdoptionId;
  }

  let engineManifestRevisionId: string | undefined;
  if (payload.engineManifestRevisionId !== undefined) {
    if (
      typeof payload.engineManifestRevisionId !== 'string' ||
      !UUID_PATTERN.test(payload.engineManifestRevisionId)
    ) {
      return fail('INVALID_PAYLOAD', 'payload.engineManifestRevisionId must be a uuid', {
        field: 'payload.engineManifestRevisionId',
      });
    }
    engineManifestRevisionId = payload.engineManifestRevisionId;
  }

  const parametersParsed = parseParameters(payload.parameters);
  if (!parametersParsed.ok) {
    return { ok: false, error: parametersParsed.error };
  }

  const command: NormalizedCommand = {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    definition: { id: definitionId, expectedVersion },
    parameters: parametersParsed.value,
  };
  if (profileAdoptionId !== undefined) command.profileAdoptionId = profileAdoptionId;
  if (engineManifestRevisionId !== undefined) command.engineManifestRevisionId = engineManifestRevisionId;

  return { ok: true, value: command };
}

/* ------------------------------------------------------------------ */
/* repo 层（数据访问，可替换为真实存储）                                */
/* ------------------------------------------------------------------ */

export interface IdempotencyRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface WageSharingDraftRepo {
  findIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(key: string, record: IdempotencyRecord): void;
  getCommittedVersion(definitionId: string): string | undefined;
  saveCommittedVersion(definitionId: string, version: string): void;
}

export class InMemoryWageSharingDraftRepo implements WageSharingDraftRepo {
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly committedVersions = new Map<string, string>();

  findIdempotency(key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(key);
  }

  saveIdempotency(key: string, record: IdempotencyRecord): void {
    this.idempotency.set(key, record);
  }

  getCommittedVersion(definitionId: string): string | undefined {
    return this.committedVersions.get(definitionId);
  }

  saveCommittedVersion(definitionId: string, version: string): void {
    this.committedVersions.set(definitionId, version);
  }
}

const defaultRepo = new InMemoryWageSharingDraftRepo();

/* ------------------------------------------------------------------ */
/* handler 层（编排）                                                   */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  repo?: WageSharingDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function handleCreateDraft(
  request: unknown,
  deps: HandlerDeps = {},
): Promise<CommandResult> {
  const repo = deps.repo ?? defaultRepo;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const parsed = parseCreateDraftRequest(request);
  if (!parsed.ok) {
    return { ok: false, status: 400, error: parsed.error };
  }
  const command = parsed.value;
  const fingerprint = fingerprintOf(command);

  // 1) 幂等：同 key 同 payload → 回放；同 key 异 payload → 冲突
  const existing = repo.findIdempotency(command.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      return {
        ok: false,
        status: 409,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey has already been used with a different request payload',
          details: { idempotencyKey: command.idempotencyKey },
        },
      };
    }
    const replayed: CreateDraftResponse = {
      status: existing.response.status,
      receipt: { ...existing.response.receipt, replayed: true },
      result: { ...existing.response.result },
    };
    return { ok: true, status: 200, body: replayed };
  }

  // 2) 乐观并发：BIGINT 业务 CAS
  const committed = repo.getCommittedVersion(command.definition.id);
  if (committed !== undefined && committed !== command.definition.expectedVersion) {
    return {
      ok: false,
      status: 409,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'payload.definition.expectedVersion is stale',
        details: { expectedVersion: command.definition.expectedVersion, committedVersion: committed },
      },
    };
  }

  const nextVersion = incrementVersion(command.definition.expectedVersion);
  if (nextVersion === undefined) {
    return {
      ok: false,
      status: 409,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'rule revision version space is exhausted',
        details: { expectedVersion: command.definition.expectedVersion },
      },
    };
  }

  // 3) 落库：新增 rule revision + 推进 control 版本
  const ruleRevisionId = newId();
  const controlObjectId = newId();
  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: command.idempotencyKey,
      completedAt: formatDateTime(now()),
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: ruleRevisionId,
          revisionRef: { kind: 'cas', committedVersion: nextVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: controlObjectId,
          revisionRef: { kind: 'cas', committedVersion: nextVersion },
        },
      ],
    },
    result: { ruleRevisionId, ruleVersion: nextVersion },
  };

  repo.saveCommittedVersion(command.definition.id, nextVersion);
  repo.saveIdempotency(command.idempotencyKey, { fingerprint, response });

  return { ok: true, status: 200, body: response };
}
