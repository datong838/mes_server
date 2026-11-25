import { createHash, randomUUID } from 'node:crypto';

/**
 * M-rule 域命令：rule.cutting.createDraft
 * 分层：handler（入参校验 + 错误码 + 编排） / service（业务规则：幂等、CAS、草案版本推进） / repo（内存数据访问）
 * 契约：cloud/contracts/schemas/rule.cutting.createDraft.request.schema.json
 *       cloud/contracts/schemas/rule.cutting.createDraft.response.schema.json
 */

/** 命令码（契约 receipt.commandCode const） */
export const COMMAND_CODE = 'rule.cutting.createDraft' as const;
/** 契约版本（契约 request.schemaVersion const） */
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'RULE_DEFINITION_NOT_FOUND'
  | 'INTERNAL_ERROR';

const HTTP_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  IDEMPOTENCY_CONFLICT: 409,
  VERSION_CONFLICT: 409,
  RULE_DEFINITION_NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
};

/** 统一领域错误，携带稳定错误码与 HTTP 语义 */
export class RuleCommandError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: readonly string[];

  constructor(code: ErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    this.httpStatus = HTTP_STATUS[code];
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* 契约类型（与冻结 schema 一一对应）                                  */
/* ------------------------------------------------------------------ */

export interface CuttingDefinitionRef {
  /** definition.id：uuid */
  id: string;
  /** 正 BIGINT 十进制字符串（非 JS number） */
  expectedVersion: string;
}

export interface CuttingParameters {
  headAllowanceMm: string;
  tailAllowanceMm: string;
  kerfMm: string;
  lastKerf: 'included' | 'excluded';
  cavityInterpretation: 'parallel_outputs' | 'single_output';
  rounding: 'floor' | 'exact_required';
  remnantMinimumMm: string;
  mixing: 'forbidden' | 'approved_compatible';
}

export interface CuttingScope {
  legalEntityIds: string[];
}

export interface CreateDraftPayload {
  parameterFamily: 'cutting';
  definition: CuttingDefinitionRef;
  parameters: CuttingParameters;
  scope: CuttingScope;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
}

export interface RevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: RevisionRef;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: 'native_rule_authored';
  replayed: boolean;
  affectedObjects: [AffectedObject, AffectedObject];
}

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: CreateDraftResult;
}

export interface CommandFailure {
  status: 'failed';
  error: { code: ErrorCode; message: string; details: readonly string[] };
}

/* ------------------------------------------------------------------ */
/* repo（内存实现，数据访问）                                          */
/* ------------------------------------------------------------------ */

export interface RuleRevisionControlRecord {
  controlId: string;
  definitionId: string;
  committedVersion: string;
}

export interface RuleRevisionRecord {
  ruleRevisionId: string;
  definitionId: string;
  ruleVersion: string;
  businessDate: string;
  reason: string;
  parameters: CuttingParameters;
  scope: CuttingScope;
  profileAdoptionId: string | null;
  engineManifestRevisionId: string | null;
  committedAt: string;
  idempotencyKey: string;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface CommitInput {
  definitionId: string;
  expectedVersion: string;
  nextVersion: string;
  revision: RuleRevisionRecord;
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

/** 内存仓储：rule_revision_control / business_rule_revision / 幂等台账 */
export class CuttingDraftStore {
  private readonly controls = new Map<string, RuleRevisionControlRecord>();
  private readonly revisions = new Map<string, RuleRevisionRecord>();
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();

  /** 注册已存在的规则定义与其当前控制版本（CAS 起点） */
  seedDefinition(definitionId: string, committedVersion = '1'): RuleRevisionControlRecord {
    if (!isUuid(definitionId)) {
      throw new RuleCommandError('VALIDATION_ERROR', 'seedDefinition requires a uuid', [
        `definitionId: ${definitionId}`,
      ]);
    }
    if (!isPositiveBigIntString(committedVersion)) {
      throw new RuleCommandError('VALIDATION_ERROR', 'seedDefinition requires a positive BIGINT string', [
        `committedVersion: ${committedVersion}`,
      ]);
    }
    const record: RuleRevisionControlRecord = {
      controlId: randomUUID(),
      definitionId,
      committedVersion,
    };
    this.controls.set(definitionId, record);
    return record;
  }

  getControl(definitionId: string): RuleRevisionControlRecord | undefined {
    return this.controls.get(definitionId);
  }

  getIdempotency(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.idempotencyRecords.get(idempotencyKey);
  }

  listRevisions(definitionId: string): RuleRevisionRecord[] {
    return [...this.revisions.values()].filter((record) => record.definitionId === definitionId);
  }

  /** 原子提交：再次校验 CAS 后一次性写入控制版本、草案与幂等记录 */
  commit(input: CommitInput): void {
    const control = this.controls.get(input.definitionId);
    if (!control) {
      throw new RuleCommandError('RULE_DEFINITION_NOT_FOUND', 'rule definition disappeared before commit', [
        `definitionId: ${input.definitionId}`,
      ]);
    }
    if (control.committedVersion !== input.expectedVersion) {
      throw new RuleCommandError('VERSION_CONFLICT', 'rule revision control was modified concurrently', [
        `expectedVersion: ${input.expectedVersion}`,
        `currentVersion: ${control.committedVersion}`,
      ]);
    }
    control.committedVersion = input.nextVersion;
    this.revisions.set(input.revision.ruleRevisionId, input.revision);
    this.idempotencyRecords.set(input.idempotencyKey, {
      fingerprint: input.fingerprint,
      response: input.response,
    });
  }
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

const REQUEST_KEYS = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'] as const;
const PAYLOAD_KEYS = [
  'parameterFamily',
  'definition',
  'parameters',
  'scope',
  'profileAdoptionId',
  'engineManifestRevisionId',
] as const;
const DEFINITION_KEYS = ['id', 'expectedVersion'] as const;
const PARAMETER_KEYS = [
  'headAllowanceMm',
  'tailAllowanceMm',
  'kerfMm',
  'lastKerf',
  'cavityInterpretation',
  'rounding',
  'remnantMinimumMm',
  'mixing',
] as const;

const LAST_KERF_VALUES = ['included', 'excluded'] as const;
const CAVITY_VALUES = ['parallel_outputs', 'single_output'] as const;
const ROUNDING_VALUES = ['floor', 'exact_required'] as const;
const MIXING_VALUES = ['forbidden', 'approved_compatible'] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
/** numeric(20,6) 非负十进制字符串 */
const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
/** 正 BIGINT 十进制字符串（无前导零，<= 9223372036854775807） */
const BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function isPositiveBigIntString(value: string): boolean {
  if (!BIGINT_PATTERN.test(value)) return false;
  try {
    return BigInt(value) <= BIGINT_MAX;
  } catch {
    return false;
  }
}

function isIsoDate(value: string): boolean {
  const matched = ISO_DATE_PATTERN.exec(value);
  if (!matched) return false;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      errors.push(`${path}.${key}: unknown property (additionalProperties=false)`);
    }
  }
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
  minLength: number,
  maxLength: number,
): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    errors.push(`${path}.${key}: expected string`);
    return '';
  }
  if (value.length < minLength || value.length > maxLength) {
    errors.push(`${path}.${key}: length must be between ${minLength} and ${maxLength}`);
    return '';
  }
  return value;
}

function readDecimal(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): string | null {
  const value = obj[key];
  if (typeof value !== 'string') {
    errors.push(`${path}.${key}: expected decimal string`);
    return null;
  }
  if (!DECIMAL_PATTERN.test(value)) {
    errors.push(`${path}.${key}: expected non-negative numeric(20,6) decimal string`);
    return null;
  }
  return value;
}

function readEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string,
  errors: string[],
): T | null {
  const value = obj[key];
  if (typeof value !== 'string') {
    errors.push(`${path}.${key}: expected string enum`);
    return null;
  }
  const matched = allowed.find((candidate) => candidate === value);
  if (matched === undefined) {
    errors.push(`${path}.${key}: expected one of [${allowed.join(', ')}]`);
    return null;
  }
  return matched;
}

function readOptionalUuid(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !isUuid(value)) {
    errors.push(`${path}.${key}: expected uuid`);
    return undefined;
  }
  return value;
}

function parseDefinition(raw: unknown, errors: string[]): CuttingDefinitionRef | null {
  const path = '$.payload.definition';
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected object`);
    return null;
  }
  const start = errors.length;
  assertNoUnknownKeys(raw, DEFINITION_KEYS, path, errors);

  const id = raw['id'];
  if (typeof id !== 'string' || !isUuid(id)) {
    errors.push(`${path}.id: expected uuid`);
  }
  const expectedVersion = raw['expectedVersion'];
  if (typeof expectedVersion !== 'string' || !isPositiveBigIntString(expectedVersion)) {
    errors.push(`${path}.expectedVersion: expected positive BIGINT decimal string (max 9223372036854775807)`);
  }

  if (errors.length > start || typeof id !== 'string' || typeof expectedVersion !== 'string') {
    return null;
  }
  return { id, expectedVersion };
}

function parseParameters(raw: unknown, errors: string[]): CuttingParameters | null {
  const path = '$.payload.parameters';
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected object`);
    return null;
  }
  const start = errors.length;
  assertNoUnknownKeys(raw, PARAMETER_KEYS, path, errors);

  const headAllowanceMm = readDecimal(raw, 'headAllowanceMm', path, errors);
  const tailAllowanceMm = readDecimal(raw, 'tailAllowanceMm', path, errors);
  const kerfMm = readDecimal(raw, 'kerfMm', path, errors);
  const remnantMinimumMm = readDecimal(raw, 'remnantMinimumMm', path, errors);
  const lastKerf = readEnum(raw, 'lastKerf', LAST_KERF_VALUES, path, errors);
  const cavityInterpretation = readEnum(raw, 'cavityInterpretation', CAVITY_VALUES, path, errors);
  const rounding = readEnum(raw, 'rounding', ROUNDING_VALUES, path, errors);
  const mixing = readEnum(raw, 'mixing', MIXING_VALUES, path, errors);

  if (
    errors.length > start ||
    headAllowanceMm === null ||
    tailAllowanceMm === null ||
    kerfMm === null ||
    remnantMinimumMm === null ||
    lastKerf === null ||
    cavityInterpretation === null ||
    rounding === null ||
    mixing === null
  ) {
    return null;
  }

  return {
    headAllowanceMm,
    tailAllowanceMm,
    kerfMm,
    lastKerf,
    cavityInterpretation,
    rounding,
    remnantMinimumMm,
    mixing,
  };
}

/**
 * scope 在契约中同样是 additionalProperties=false，但本卡给出的 schema 片段在
 * legalEntityIds 处被截断；因此这里强校验 legalEntityIds（uuid 数组、1..500、不重复），
 * 对其余同层属性保持容忍，避免误拒上游契约中未展示的合法维度字段。
 */
function parseScope(raw: unknown, errors: string[]): CuttingScope | null {
  const path = '$.payload.scope';
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected object`);
    return null;
  }
  const start = errors.length;
  const idsRaw = raw['legalEntityIds'];
  const legalEntityIds: string[] = [];

  if (!Array.isArray(idsRaw)) {
    errors.push(`${path}.legalEntityIds: expected array of uuid`);
  } else if (idsRaw.length < 1 || idsRaw.length > 500) {
    errors.push(`${path}.legalEntityIds: length must be between 1 and 500`);
  } else {
    idsRaw.forEach((item, index) => {
      if (typeof item !== 'string' || !isUuid(item)) {
        errors.push(`${path}.legalEntityIds[${index}]: expected uuid`);
        return;
      }
      legalEntityIds.push(item);
    });
    if (new Set(legalEntityIds).size !== legalEntityIds.length) {
      errors.push(`${path}.legalEntityIds: duplicate values are not allowed`);
    }
  }

  if (errors.length > start || legalEntityIds.length === 0) {
    return null;
  }
  return { legalEntityIds };
}

function parsePayload(raw: unknown, errors: string[]): CreateDraftPayload | null {
  const path = '$.payload';
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected object`);
    return null;
  }
  const start = errors.length;
  assertNoUnknownKeys(raw, PAYLOAD_KEYS, path, errors);

  if (raw['parameterFamily'] !== 'cutting') {
    errors.push(`${path}.parameterFamily: expected "cutting"`);
  }

  const definition = parseDefinition(raw['definition'], errors);
  const parameters = parseParameters(raw['parameters'], errors);
  const scope = parseScope(raw['scope'], errors);
  const profileAdoptionId = readOptionalUuid(raw, 'profileAdoptionId', path, errors);
  const engineManifestRevisionId = readOptionalUuid(raw, 'engineManifestRevisionId', path, errors);

  if (errors.length > start || definition === null || parameters === null || scope === null) {
    return null;
  }

  const payload: CreateDraftPayload = {
    parameterFamily: 'cutting',
    definition,
    parameters,
    scope,
  };
  if (profileAdoptionId !== undefined) payload.profileAdoptionId = profileAdoptionId;
  if (engineManifestRevisionId !== undefined) payload.engineManifestRevisionId = engineManifestRevisionId;
  return payload;
}

function parseRequest(raw: unknown, errors: string[]): CreateDraftRequest | null {
  if (!isPlainObject(raw)) {
    errors.push('$: expected object');
    return null;
  }
  const start = errors.length;
  assertNoUnknownKeys(raw, REQUEST_KEYS, '$', errors);

  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    errors.push(`$.schemaVersion: expected "${SCHEMA_VERSION}"`);
  }
  const idempotencyKey = readString(raw, 'idempotencyKey', '$', errors, 1, 128);
  const businessDate = readString(raw, 'businessDate', '$', errors, 1, 32);
  if (businessDate !== '' && !isIsoDate(businessDate)) {
    errors.push('$.businessDate: expected format "date" (YYYY-MM-DD)');
  }
  const reason = readString(raw, 'reason', '$', errors, 1, 2000);
  const payload = parsePayload(raw['payload'], errors);

  if (errors.length > start || payload === null) {
    return null;
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload,
  };
}

/** handler 层入参校验：不合法直接抛 VALIDATION_ERROR + 错误明细 */
export function validateRequest(rawRequest: unknown): CreateDraftRequest {
  const errors: string[] = [];
  const parsed = parseRequest(rawRequest, errors);
  if (parsed === null || errors.length > 0) {
    throw new RuleCommandError(
      'VALIDATION_ERROR',
      'request does not satisfy rule.cutting.createDraft.request.schema.json',
      errors.length > 0 ? errors : ['$: invalid request'],
    );
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* service（业务编排）                                                 */
/* ------------------------------------------------------------------ */

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key] ?? null)}`).join(',')}}`;
}

function fingerprintOf(request: CreateDraftRequest): string {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

/** 契约要求微秒精度：YYYY-MM-DDTHH:mm:ss.SSSSSSZ */
function formatMicrosecondUtc(date: Date): string {
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

export interface HandlerDeps {
  store?: CuttingDraftStore;
  now?: () => Date;
  newId?: () => string;
}

let defaultStore: CuttingDraftStore | undefined;

export function getDefaultStore(): CuttingDraftStore {
  if (defaultStore === undefined) {
    defaultStore = new CuttingDraftStore();
  }
  return defaultStore;
}

export function resetDefaultStore(): void {
  defaultStore = new CuttingDraftStore();
}

function runCreateDraft(
  request: CreateDraftRequest,
  store: CuttingDraftStore,
  now: () => Date,
  newId: () => string,
): CreateDraftResponse {
  const fingerprint = fingerprintOf(request);

  // 幂等：同 key + 同指纹 -> 重放；同 key + 不同指纹 -> 冲突
  const replay = store.getIdempotency(request.idempotencyKey);
  if (replay !== undefined) {
    if (replay.fingerprint !== fingerprint) {
      throw new RuleCommandError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey was already used with a different request payload',
        [`idempotencyKey: ${request.idempotencyKey}`],
      );
    }
    return {
      ...replay.response,
      receipt: { ...replay.response.receipt, replayed: true },
    };
  }

  const definitionId = request.payload.definition.id;
  const control = store.getControl(definitionId);
  if (control === undefined) {
    throw new RuleCommandError('RULE_DEFINITION_NOT_FOUND', 'cutting rule definition not found', [
      `definitionId: ${definitionId}`,
    ]);
  }

  const expectedVersion = BigInt(request.payload.definition.expectedVersion);
  const currentVersion = BigInt(control.committedVersion);
  if (expectedVersion !== currentVersion) {
    throw new RuleCommandError(
      'VERSION_CONFLICT',
      'expectedVersion does not match the current rule revision control version',
      [`expectedVersion: ${expectedVersion.toString()}`, `currentVersion: ${currentVersion.toString()}`],
    );
  }

  const nextVersion = (currentVersion + 1n).toString();
  const ruleRevisionId = newId();
  const completedAt = formatMicrosecondUtc(now());

  const revision: RuleRevisionRecord = {
    ruleRevisionId,
    definitionId,
    ruleVersion: nextVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    parameters: request.payload.parameters,
    scope: request.payload.scope,
    profileAdoptionId: request.payload.profileAdoptionId ?? null,
    engineManifestRevisionId: request.payload.engineManifestRevisionId ?? null,
    committedAt: completedAt,
    idempotencyKey: request.idempotencyKey,
  };

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt,
      resultKind: 'native_rule_authored',
      replayed: false,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: ruleRevisionId,
          revisionRef: { kind: 'cas', committedVersion: nextVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: control.controlId,
          revisionRef: { kind: 'cas', committedVersion: nextVersion },
        },
      ],
    },
    result: { ruleRevisionId, ruleVersion: nextVersion },
  };

  store.commit({
    definitionId,
    expectedVersion: control.committedVersion,
    nextVersion,
    revision,
    idempotencyKey: request.idempotencyKey,
    fingerprint,
    response,
  });

  return response;
}

/** 命令入口：校验 -> 幂等 -> CAS -> 提交 */
export function createDraftCuttingRule(
  rawRequest: unknown,
  deps: HandlerDeps = {},
): CreateDraftResponse {
  const request = validateRequest(rawRequest);
  const store = deps.store ?? getDefaultStore();
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  return runCreateDraft(request, store, now, newId);
}

/** 把领域错误映射为统一失败响应（供上层 HTTP 适配器使用） */
export function toCommandFailure(error: unknown): CommandFailure {
  if (error instanceof RuleCommandError) {
    return {
      status: 'failed',
      error: { code: error.code, message: error.message, details: error.details },
    };
  }
  const message = error instanceof Error ? error.message : 'unexpected error';
  return {
    status: 'failed',
    error: { code: 'INTERNAL_ERROR', message, details: [message] },
  };
}
