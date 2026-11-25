/**
 * rule.productionTolerance.createDraft
 *
 * 模块 M-rule / 域 rule / 原生规则编写协议 u21-native-rule-authoring.2。
 *
 * 分层（同文件内明确分区）：
 *  - handler : 入参校验（对齐冻结的 request schema）+ 编排，失败抛出带错误码的 RuleCommandError
 *  - service : 业务规则（幂等重放、CAS 版本推进、领域守卫）
 *  - repo    : 数据访问（内存实现，装配时可替换为真实事务仓储）
 *
 * 契约要点：
 *  - request.payload.parameterFamily 必须为 'productionTolerance'
 *  - definition.expectedVersion 是对 business_rule_revision 的实际 BIGINT CAS 十进制字符串（禁用 JS number）
 *  - 成功时同时提交 business_rule_revision 与 rule_revision_control 两个对象（affectedObjects 恰好 2 项）
 *  - 相同 idempotencyKey + 相同载荷 → 重放（replayed=true，不推进版本）
 *  - 相同 idempotencyKey + 不同载荷 → E_IDEMPOTENCY_CONFLICT
 */

export const COMMAND_CODE = 'rule.productionTolerance.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const PARAMETER_FAMILY = 'productionTolerance' as const;
export const RESULT_KIND = 'native_rule_authored' as const;

/** 规则聚合首次被观察时使用的已提交版本（正整数十进制字符串）。 */
export const INITIAL_COMMITTED_VERSION = '1';
/** 有符号 64 位整数上界，与冻结 schema 的 CAS 版本 pattern 一致。 */
export const INT64_MAX_STRING = '9223372036854775807';

export const TASK_KINDS = ['first_production', 'rework', 'trial'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/* ────────────────────────────── 错误模型 ────────────────────────────── */

export type RuleErrorCode =
  | 'E_INVALID_ARGUMENT'
  | 'E_SCHEMA_VERSION_UNSUPPORTED'
  | 'E_PARAMETER_FAMILY_MISMATCH'
  | 'E_DOMAIN_GUARD'
  | 'E_VERSION_CONFLICT'
  | 'E_IDEMPOTENCY_CONFLICT';

export interface RuleErrorDetails {
  readonly field?: string;
  readonly expected?: string;
  readonly received?: string;
  readonly [key: string]: unknown;
}

export class RuleCommandError extends Error {
  readonly code: RuleErrorCode;
  readonly details: RuleErrorDetails;

  constructor(code: RuleErrorCode, message: string, details: RuleErrorDetails = {}) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, RuleCommandError.prototype);
  }
}

function invalidArgument(message: string, field: string, extra: RuleErrorDetails = {}): RuleCommandError {
  return new RuleCommandError('E_INVALID_ARGUMENT', message, { field, ...extra });
}

/* ────────────────────────────── 领域类型 ────────────────────────────── */

export interface ProductionToleranceDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface QuantityWithUom {
  value: string;
  uomId: string;
}

export interface ProductionToleranceParameters {
  overproductionRate: string;
  absoluteMaximum: QuantityWithUom;
  applicableTaskKinds: TaskKind[];
  exceptionMaximumDays: number;
  requireAdditionalApproval: boolean;
}

export interface ProductionToleranceScope {
  legalEntityIds: string[];
  siteIds: string[];
}

export interface ProductionTolerancePayload {
  parameterFamily: typeof PARAMETER_FAMILY;
  definition: ProductionToleranceDefinitionRef;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters: ProductionToleranceParameters;
  scope: ProductionToleranceScope;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: ProductionTolerancePayload;
}

export type AffectedObjectType = 'business_rule_revision' | 'rule_revision_control';

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

/* ────────────────────────────── 校验原语 ────────────────────────────── */

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const OVERPRODUCTION_RATE_PATTERN = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/;
const QUANTITY_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_INT_STRING_PATTERN = /^[1-9][0-9]{0,18}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw invalidArgument(`${field} must be an object`, field, { received: typeof value });
  }
  return value;
}

function requireOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalidArgument(`${field}.${key} is not allowed`, `${field}.${key}`);
    }
  }
}

function requireStringField(value: unknown, field: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalidArgument(`${field} must be a string`, field, { received: typeof value });
  }
  if (value.length < minLength || value.length > maxLength) {
    throw invalidArgument(`${field} length must be between ${minLength} and ${maxLength}`, field, {
      received: String(value.length),
    });
  }
  return value;
}

function requireNonBlankStringField(value: unknown, field: string, minLength: number, maxLength: number): string {
  const text = requireStringField(value, field, minLength, maxLength);
  if (text.trim().length === 0) {
    throw invalidArgument(`${field} must not be blank`, field);
  }
  return text;
}

function requireBooleanField(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw invalidArgument(`${field} must be a boolean`, field, { received: typeof value });
  }
  return value;
}

function requireIntegerField(value: unknown, field: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalidArgument(`${field} must be an integer`, field, { received: typeof value });
  }
  if (value < minimum || value > maximum) {
    throw invalidArgument(`${field} must be between ${minimum} and ${maximum}`, field, { received: String(value) });
  }
  return value;
}

function requirePatternString(value: unknown, pattern: RegExp, field: string, description: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw invalidArgument(`${field} must match ${description}`, field, {
      received: typeof value === 'string' ? value : typeof value,
    });
  }
  return value;
}

function requireUuidField(value: unknown, field: string): string {
  return requirePatternString(value, UUID_PATTERN, field, 'a UUID');
}

function optionalUuidField(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireUuidField(value, field);
}

function requireUuidArray(value: unknown, field: string, minItems: number, maxItems: number): string[] {
  if (!Array.isArray(value)) {
    throw invalidArgument(`${field} must be an array`, field, { received: typeof value });
  }
  if (value.length < minItems || value.length > maxItems) {
    throw invalidArgument(`${field} must contain between ${minItems} and ${maxItems} items`, field, {
      received: String(value.length),
    });
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const itemField = `${field}[${index}]`;
    const item = requireUuidField(value[index], itemField);
    if (seen.has(item)) {
      throw invalidArgument(`${field} items must be unique`, itemField, { received: item });
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function requireDateField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    throw invalidArgument(`${field} must be a date in YYYY-MM-DD format`, field, {
      received: typeof value === 'string' ? value : typeof value,
    });
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw invalidArgument(`${field} is not a valid calendar date`, field, { received: value });
  }
  return value;
}

/** 与冻结 schema 的 CAS pattern 等价：正的有符号 64 位整数十进制字符串（无前导零）。 */
export function isPositiveInt64String(value: string): boolean {
  if (!POSITIVE_INT_STRING_PATTERN.test(value)) {
    return false;
  }
  if (value.length < INT64_MAX_STRING.length) {
    return true;
  }
  return value <= INT64_MAX_STRING;
}

/** 十进制字符串自增（避免使用 JS number / BigInt，保持跨 target 可编译）。 */
export function incrementPositiveIntString(value: string): string {
  const digits = value.split('');
  let index = digits.length - 1;
  while (index >= 0) {
    const digit = digits[index];
    if (digit === undefined) {
      throw invalidArgument('version string is empty', 'request.payload.definition.expectedVersion');
    }
    if (digit === '9') {
      digits[index] = '0';
      index -= 1;
    } else {
      digits[index] = String(Number(digit) + 1);
      return digits.join('');
    }
  }
  return `1${digits.join('')}`;
}

/** 严格大于 0 的十进制字符串（用于领域守卫，不经过 JS number）。 */
export function isStrictlyPositiveDecimal(value: string): boolean {
  let sawNonZero = false;
  for (const char of value) {
    if (char >= '1' && char <= '9') {
      sawNonZero = true;
    } else if (char !== '0' && char !== '.') {
      return false;
    }
  }
  return sawNonZero;
}

/** 固定 6 位微秒的 ISO 瞬时（response schema 的 completedAt pattern）。 */
export function formatInstant(instant: Date): string {
  const timestamp = instant.getTime();
  if (Number.isNaN(timestamp)) {
    throw invalidArgument('clock returned an invalid date', 'clock');
  }
  const iso = instant.toISOString();
  return `${iso.slice(0, 19)}.${iso.slice(20, 23)}000Z`;
}

function createUuidV4(): string {
  const bytes: number[] = [];
  for (let index = 0; index < 16; index += 1) {
    bytes.push(Math.floor(Math.random() * 256));
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0'));
  const head = hex.slice(0, 4).join('');
  const part2 = hex.slice(4, 6).join('');
  const part3 = hex.slice(6, 8).join('');
  const part4 = hex.slice(8, 10).join('');
  const tail = hex.slice(10, 16).join('');
  return `${head}-${part2}-${part3}-${part4}-${tail}`;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/* ────────────────────────────── 入参解析 ────────────────────────────── */

function parseDefinition(input: unknown): ProductionToleranceDefinitionRef {
  const field = 'request.payload.definition';
  const obj = requireObject(input, field);
  requireOnlyKeys(obj, ['id', 'expectedVersion'], field);
  const id = requireUuidField(obj['id'], `${field}.id`);
  const expectedVersion = requirePatternString(
    obj['expectedVersion'],
    POSITIVE_INT_STRING_PATTERN,
    `${field}.expectedVersion`,
    'a positive int64 decimal string',
  );
  if (!isPositiveInt64String(expectedVersion)) {
    throw invalidArgument(`${field}.expectedVersion exceeds int64 range`, `${field}.expectedVersion`, {
      received: expectedVersion,
    });
  }
  return { id, expectedVersion };
}

function parseAbsoluteMaximum(input: unknown): QuantityWithUom {
  const field = 'request.payload.parameters.absoluteMaximum';
  const obj = requireObject(input, field);
  requireOnlyKeys(obj, ['value', 'uomId'], field);
  const value = requirePatternString(obj['value'], QUANTITY_PATTERN, `${field}.value`, 'numeric(14,6)');
  const uomId = requireUuidField(obj['uomId'], `${field}.uomId`);
  return { value, uomId };
}

function parseTaskKinds(input: unknown): TaskKind[] {
  const field = 'request.payload.parameters.applicableTaskKinds';
  if (!Array.isArray(input)) {
    throw invalidArgument(`${field} must be an array`, field, { received: typeof input });
  }
  if (input.length < 1 || input.length > 500) {
    throw invalidArgument(`${field} must contain between 1 and 500 items`, field, { received: String(input.length) });
  }
  const result: TaskKind[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (typeof item !== 'string' || !(TASK_KINDS as readonly string[]).includes(item)) {
      throw invalidArgument(`${field}[${index}] must be one of ${TASK_KINDS.join(', ')}`, `${field}[${index}]`, {
        received: typeof item === 'string' ? item : typeof item,
      });
    }
    result.push(item as TaskKind);
  }
  return result;
}

function parseParameters(input: unknown): ProductionToleranceParameters {
  const field = 'request.payload.parameters';
  const obj = requireObject(input, field);
  requireOnlyKeys(
    obj,
    ['overproductionRate', 'absoluteMaximum', 'applicableTaskKinds', 'exceptionMaximumDays', 'requireAdditionalApproval'],
    field,
  );
  const overproductionRate = requirePatternString(
    obj['overproductionRate'],
    OVERPRODUCTION_RATE_PATTERN,
    `${field}.overproductionRate`,
    'numeric(12,6)',
  );
  const absoluteMaximum = parseAbsoluteMaximum(obj['absoluteMaximum']);
  const applicableTaskKinds = parseTaskKinds(obj['applicableTaskKinds']);
  const exceptionMaximumDays = requireIntegerField(
    obj['exceptionMaximumDays'],
    `${field}.exceptionMaximumDays`,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const requireAdditionalApproval = requireBooleanField(
    obj['requireAdditionalApproval'],
    `${field}.requireAdditionalApproval`,
  );
  return { overproductionRate, absoluteMaximum, applicableTaskKinds, exceptionMaximumDays, requireAdditionalApproval };
}

function parseScope(input: unknown): ProductionToleranceScope {
  const field = 'request.payload.scope';
  const obj = requireObject(input, field);
  requireOnlyKeys(obj, ['legalEntityIds', 'siteIds'], field);
  const legalEntityIds = requireUuidArray(obj['legalEntityIds'], `${field}.legalEntityIds`, 1, 500);
  const siteIds =
    obj['siteIds'] === undefined ? [] : requireUuidArray(obj['siteIds'], `${field}.siteIds`, 0, 500);
  return { legalEntityIds, siteIds };
}

function parsePayload(input: unknown): ProductionTolerancePayload {
  const field = 'request.payload';
  const obj = requireObject(input, field);
  requireOnlyKeys(
    obj,
    ['parameterFamily', 'definition', 'profileAdoptionId', 'engineManifestRevisionId', 'parameters', 'scope'],
    field,
  );
  const parameterFamily = obj['parameterFamily'];
  if (parameterFamily !== PARAMETER_FAMILY) {
    throw new RuleCommandError(
      'E_PARAMETER_FAMILY_MISMATCH',
      `${field}.parameterFamily must be ${PARAMETER_FAMILY}`,
      {
        field: `${field}.parameterFamily`,
        expected: PARAMETER_FAMILY,
        received: typeof parameterFamily === 'string' ? parameterFamily : typeof parameterFamily,
      },
    );
  }
  const definition = parseDefinition(obj['definition']);
  const profileAdoptionId = optionalUuidField(obj['profileAdoptionId'], `${field}.profileAdoptionId`);
  const engineManifestRevisionId = optionalUuidField(obj['engineManifestRevisionId'], `${field}.engineManifestRevisionId`);
  const parameters = parseParameters(obj['parameters']);
  const scope = parseScope(obj['scope']);
  return {
    parameterFamily: PARAMETER_FAMILY,
    definition,
    ...(profileAdoptionId === undefined ? {} : { profileAdoptionId }),
    ...(engineManifestRevisionId === undefined ? {} : { engineManifestRevisionId }),
    parameters,
    scope,
  };
}

/** 入参校验：失败抛 RuleCommandError（E_INVALID_ARGUMENT / E_SCHEMA_VERSION_UNSUPPORTED / E_PARAMETER_FAMILY_MISMATCH）。 */
export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  const root = requireObject(input, 'request');
  requireOnlyKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], 'request');

  const schemaVersion = root['schemaVersion'];
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new RuleCommandError('E_SCHEMA_VERSION_UNSUPPORTED', `request.schemaVersion must be ${SCHEMA_VERSION}`, {
      field: 'request.schemaVersion',
      expected: SCHEMA_VERSION,
      received: typeof schemaVersion === 'string' ? schemaVersion : typeof schemaVersion,
    });
  }

  const idempotencyKey = requireStringField(root['idempotencyKey'], 'request.idempotencyKey', 1, 128);
  const businessDate = requireDateField(root['businessDate'], 'request.businessDate');
  const reason = requireNonBlankStringField(root['reason'], 'request.reason', 1, 2000);
  const payload = parsePayload(root['payload']);

  return { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload };
}

/* ────────────────────────────── 仓储（repo） ────────────────────────────── */

export interface RuleRevisionRecord {
  ruleRevisionId: string;
  ruleControlId: string;
  definitionId: string;
  parameterFamily: typeof PARAMETER_FAMILY;
  status: 'draft';
  ruleVersion: string;
  businessDate: string;
  reason: string;
  parameters: ProductionToleranceParameters;
  scope: ProductionToleranceScope;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  createdAt: string;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface ProductionToleranceRepository {
  getCommittedVersion(definitionId: string): Promise<string | undefined>;
  setCommittedVersion(definitionId: string, committedVersion: string): Promise<void>;
  insertRevision(record: RuleRevisionRecord): Promise<void>;
  findRevisionById(ruleRevisionId: string): Promise<RuleRevisionRecord | undefined>;
  getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): Promise<void>;
}

export function createInMemoryProductionToleranceRepository(): ProductionToleranceRepository {
  const committedVersions = new Map<string, string>();
  const revisions = new Map<string, RuleRevisionRecord>();
  const idempotencyRecords = new Map<string, IdempotencyRecord>();

  return {
    async getCommittedVersion(definitionId: string): Promise<string | undefined> {
      return committedVersions.get(definitionId);
    },
    async setCommittedVersion(definitionId: string, committedVersion: string): Promise<void> {
      committedVersions.set(definitionId, committedVersion);
    },
    async insertRevision(record: RuleRevisionRecord): Promise<void> {
      revisions.set(record.ruleRevisionId, record);
    },
    async findRevisionById(ruleRevisionId: string): Promise<RuleRevisionRecord | undefined> {
      return revisions.get(ruleRevisionId);
    },
    async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
      return idempotencyRecords.get(idempotencyKey);
    },
    async putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
      idempotencyRecords.set(idempotencyKey, record);
    },
  };
}

/* ────────────────────────────── 业务（service） ────────────────────────────── */

function assertDomainGuards(request: CreateDraftRequest): void {
  const maximum = request.payload.parameters.absoluteMaximum.value;
  if (!isStrictlyPositiveDecimal(maximum)) {
    throw new RuleCommandError('E_DOMAIN_GUARD', 'absoluteMaximum.value must be strictly greater than 0', {
      field: 'request.payload.parameters.absoluteMaximum.value',
      received: maximum,
    });
  }
}

function markReplayed(response: CreateDraftResponse): CreateDraftResponse {
  return {
    status: response.status,
    receipt: {
      receiptId: response.receipt.receiptId,
      commandCode: response.receipt.commandCode,
      idempotencyKey: response.receipt.idempotencyKey,
      completedAt: response.receipt.completedAt,
      resultKind: response.receipt.resultKind,
      replayed: true,
      affectedObjects: response.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { kind: item.revisionRef.kind, committedVersion: item.revisionRef.committedVersion },
      })),
    },
    result: { ruleRevisionId: response.result.ruleRevisionId, ruleVersion: response.result.ruleVersion },
  };
}

export class ProductionToleranceDraftService {
  private readonly repository: ProductionToleranceRepository;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(
    repository: ProductionToleranceRepository,
    now: () => Date = () => new Date(),
    newId: () => string = createUuidV4,
  ) {
    this.repository = repository;
    this.now = now;
    this.newId = newId;
  }

  async createDraft(request: CreateDraftRequest): Promise<CreateDraftResponse> {
    assertDomainGuards(request);

    const fingerprint = stableStringify(request);
    const existingIdempotency = await this.repository.getIdempotencyRecord(request.idempotencyKey);
    if (existingIdempotency !== undefined) {
      if (existingIdempotency.fingerprint !== fingerprint) {
        throw new RuleCommandError(
          'E_IDEMPOTENCY_CONFLICT',
          `idempotencyKey ${request.idempotencyKey} was already used with a different payload`,
          { field: 'request.idempotencyKey', received: request.idempotencyKey },
        );
      }
      return markReplayed(existingIdempotency.response);
    }

    const definition = request.payload.definition;
    const currentVersion = (await this.repository.getCommittedVersion(definition.id)) ?? INITIAL_COMMITTED_VERSION;
    if (definition.expectedVersion !== currentVersion) {
      throw new RuleCommandError(
        'E_VERSION_CONFLICT',
        `expectedVersion ${definition.expectedVersion} does not match current committed version ${currentVersion}`,
        {
          field: 'request.payload.definition.expectedVersion',
          expected: currentVersion,
          received: definition.expectedVersion,
        },
      );
    }

    const committedVersion = incrementPositiveIntString(currentVersion);
    const completedAt = formatInstant(this.now());
    const ruleRevisionId = this.newId();
    const ruleControlId = this.newId();

    const record: RuleRevisionRecord = {
      ruleRevisionId,
      ruleControlId,
      definitionId: definition.id,
      parameterFamily: PARAMETER_FAMILY,
      status: 'draft',
      ruleVersion: committedVersion,
      businessDate: request.businessDate,
      reason: request.reason,
      parameters: cloneJson(request.payload.parameters),
      scope: cloneJson(request.payload.scope),
      createdAt: completedAt,
      ...(request.payload.profileAdoptionId === undefined
        ? {}
        : { profileAdoptionId: request.payload.profileAdoptionId }),
      ...(request.payload.engineManifestRevisionId === undefined
        ? {}
        : { engineManifestRevisionId: request.payload.engineManifestRevisionId }),
    };

    await this.repository.insertRevision(record);
    await this.repository.setCommittedVersion(definition.id, committedVersion);

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: this.newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        completedAt,
        resultKind: RESULT_KIND,
        replayed: false,
        affectedObjects: [
          {
            objectType: 'business_rule_revision',
            objectId: ruleRevisionId,
            revisionRef: { kind: 'cas', committedVersion },
          },
          {
            objectType: 'rule_revision_control',
            objectId: ruleControlId,
            revisionRef: { kind: 'cas', committedVersion },
          },
        ],
      },
      result: { ruleRevisionId, ruleVersion: committedVersion },
    };

    await this.repository.putIdempotencyRecord(request.idempotencyKey, { fingerprint, response });
    return response;
  }
}

/* ────────────────────────────── 编排（handler） ────────────────────────────── */

export interface CreateDraftHandler {
  readonly commandCode: typeof COMMAND_CODE;
  handle(request: unknown): Promise<CreateDraftResponse>;
}

export interface CreateDraftHandlerDeps {
  readonly repository?: ProductionToleranceRepository;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export function createProductionToleranceCreateDraftHandler(
  deps: CreateDraftHandlerDeps = {},
): CreateDraftHandler {
  const repository = deps.repository ?? createInMemoryProductionToleranceRepository();
  const service = new ProductionToleranceDraftService(repository, deps.now, deps.newId);

  return {
    commandCode: COMMAND_CODE,
    async handle(request: unknown): Promise<CreateDraftResponse> {
      const parsed = parseCreateDraftRequest(request);
      return service.createDraft(parsed);
    },
  };
}

let defaultHandler: CreateDraftHandler | undefined;

/** 模块级默认编排入口（装配默认内存仓储），供 command-bus 直接调用。 */
export function handleProductionToleranceCreateDraft(request: unknown): Promise<CreateDraftResponse> {
  if (defaultHandler === undefined) {
    defaultHandler = createProductionToleranceCreateDraftHandler();
  }
  return defaultHandler.handle(request);
}
