import { createHash, randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ *
 * 冻结契约常量（cloud/contracts/schemas/rule.qualityConcession.createDraft.*）
 * ------------------------------------------------------------------ */
export const COMMAND_CODE = 'rule.qualityConcession.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const PARAMETER_FAMILY = 'qualityConcession' as const;
export const MAX_INT64_DECIMAL = '9223372036854775807';

/* ------------------------------------------------------------------ *
 * 统一结果封装（错误码显式化，不抛裸异常给上层）
 * ------------------------------------------------------------------ */
export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

function succeed<T>(value: T): HandlerResult<T> {
  return { ok: true, value };
}

function fail(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): HandlerResult<never> {
  return details === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, details } };
}

/* ------------------------------------------------------------------ *
 * 领域类型（字段与冻结 schema 一一对应）
 * ------------------------------------------------------------------ */
export type PermittedPurpose = 'specified_customer' | 'specified_operation';

export interface RuleObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface CasRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface Quantity {
  readonly value: string;
  readonly uomId: string;
}

export interface Parameters {
  readonly standardRevision: RuleObjectRef;
  readonly samplingRevision: RuleObjectRef;
  readonly permittedPurpose: PermittedPurpose;
  readonly maximumQuantity: Quantity;
  readonly validityDays: number;
  readonly requireCustomerEvidence: boolean;
}

export interface Payload {
  readonly parameterFamily: typeof PARAMETER_FAMILY;
  readonly definition: CasRef;
  readonly profileAdoptionId?: string;
  readonly engineManifestRevisionId?: string;
  readonly parameters: Parameters;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: Payload;
}

export interface RevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface AffectedObject {
  readonly objectType: 'business_rule_revision' | 'rule_revision_control';
  readonly objectId: string;
  readonly revisionRef: RevisionRef;
}

export interface Receipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly completedAt: string;
  readonly resultKind: 'native_rule_authored';
  readonly replayed: boolean;
  readonly affectedObjects: [AffectedObject, AffectedObject];
}

export interface CreateDraftResult {
  readonly ruleRevisionId: string;
  readonly ruleVersion: string;
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: Receipt;
  readonly result: CreateDraftResult;
}

/* ------------------------------------------------------------------ *
 * 输入校验（strict，等价于 request.schema.json）
 * ------------------------------------------------------------------ */
type JsonObject = Record<string, unknown>;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const QUANTITY_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const POSITIVE_INT64_PATTERN = /^[1-9][0-9]{0,18}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

class InvalidArgument extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'InvalidArgument';
    this.path = path;
  }
}

interface StringOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly format?: 'uuid' | 'date';
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown, path: string, allowedKeys: readonly string[]): JsonObject {
  if (!isJsonObject(value)) throw new InvalidArgument(path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) {
      throw new InvalidArgument(`${path}.${key}`, 'is not an allowed property');
    }
  }
  return value;
}

function isIsoDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

function isPositiveInt64Decimal(value: string): boolean {
  if (!POSITIVE_INT64_PATTERN.test(value)) return false;
  if (value.length < MAX_INT64_DECIMAL.length) return true;
  return value <= MAX_INT64_DECIMAL;
}

function incrementDecimalString(value: string): string {
  const digits = value.split('');
  let index = digits.length - 1;
  let carry = 1;
  while (index >= 0 && carry === 1) {
    const current = digits[index];
    const digit = current === undefined ? 0 : Number(current);
    const sum = digit + carry;
    digits[index] = String(sum % 10);
    carry = sum >= 10 ? 1 : 0;
    index -= 1;
  }
  const head = carry === 1 ? '1' : '';
  return `${head}${digits.join('')}`;
}

function asString(value: unknown, path: string, options: StringOptions = {}): string {
  if (typeof value !== 'string') throw new InvalidArgument(path, 'must be a string');
  if (options.minLength !== undefined && value.length < options.minLength) {
    throw new InvalidArgument(path, `must have at least ${options.minLength} characters`);
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new InvalidArgument(path, `must have at most ${options.maxLength} characters`);
  }
  if (options.format === 'uuid' && !UUID_PATTERN.test(value)) {
    throw new InvalidArgument(path, 'must be a uuid');
  }
  if (options.format === 'date' && !isIsoDate(value)) {
    throw new InvalidArgument(path, 'must be an ISO-8601 date (YYYY-MM-DD)');
  }
  return value;
}

function asInteger(value: unknown, path: string, minimum?: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new InvalidArgument(path, 'must be an integer');
  }
  if (minimum !== undefined && value < minimum) {
    throw new InvalidArgument(path, `must be greater than or equal to ${minimum}`);
  }
  return value;
}

function asBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new InvalidArgument(path, 'must be a boolean');
  return value;
}

function requireValue(source: JsonObject, key: string, path: string): unknown {
  const value = source[key];
  if (value === undefined) throw new InvalidArgument(`${path}.${key}`, 'is required');
  return value;
}

function requiredString(
  source: JsonObject,
  key: string,
  path: string,
  options: StringOptions = {},
): string {
  return asString(requireValue(source, key, path), `${path}.${key}`, options);
}

function requiredInteger(source: JsonObject, key: string, path: string, minimum?: number): number {
  return asInteger(requireValue(source, key, path), `${path}.${key}`, minimum);
}

function requiredBoolean(source: JsonObject, key: string, path: string): boolean {
  return asBoolean(requireValue(source, key, path), `${path}.${key}`);
}

function optionalString(
  source: JsonObject,
  key: string,
  path: string,
  options: StringOptions = {},
): string | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  return asString(value, `${path}.${key}`, options);
}

const REQUEST_KEYS = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'] as const;
const PAYLOAD_KEYS = [
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
] as const;
const DEFINITION_KEYS = ['id', 'expectedVersion'] as const;
const REVISION_KEYS = ['id', 'expectedVersion'] as const;
const QUANTITY_KEYS = ['value', 'uomId'] as const;
const PARAMETER_KEYS = [
  'standardRevision',
  'samplingRevision',
  'permittedPurpose',
  'maximumQuantity',
  'validityDays',
  'requireCustomerEvidence',
] as const;

function parseRevisionRef(value: unknown, path: string): RuleObjectRef {
  const source = asObject(value, path, REVISION_KEYS);
  return {
    id: requiredString(source, 'id', path, { format: 'uuid' }),
    expectedVersion: requiredInteger(source, 'expectedVersion', path, 1),
  };
}

function parseDefinition(value: unknown, path: string): CasRef {
  const source = asObject(value, path, DEFINITION_KEYS);
  const expectedVersion = requiredString(source, 'expectedVersion', path, {
    minLength: 1,
    maxLength: 19,
  });
  if (!isPositiveInt64Decimal(expectedVersion)) {
    throw new InvalidArgument(`${path}.expectedVersion`, 'must be a positive int64 decimal string');
  }
  return {
    id: requiredString(source, 'id', path, { format: 'uuid' }),
    expectedVersion,
  };
}

function parseQuantity(value: unknown, path: string): Quantity {
  const source = asObject(value, path, QUANTITY_KEYS);
  const raw = requiredString(source, 'value', path);
  if (!QUANTITY_PATTERN.test(raw)) {
    throw new InvalidArgument(
      `${path}.value`,
      'must be a non-negative decimal with at most 6 fraction digits',
    );
  }
  if (!(Number(raw) > 0)) {
    throw new InvalidArgument(`${path}.value`, 'must be strictly greater than 0');
  }
  return {
    value: raw,
    uomId: requiredString(source, 'uomId', path, { format: 'uuid' }),
  };
}

function parseParameters(value: unknown, path: string): Parameters {
  const source = asObject(value, path, PARAMETER_KEYS);
  const purpose = requiredString(source, 'permittedPurpose', path);
  if (purpose !== 'specified_customer' && purpose !== 'specified_operation') {
    throw new InvalidArgument(
      `${path}.permittedPurpose`,
      'must be specified_customer or specified_operation',
    );
  }
  return {
    standardRevision: parseRevisionRef(
      requireValue(source, 'standardRevision', path),
      `${path}.standardRevision`,
    ),
    samplingRevision: parseRevisionRef(
      requireValue(source, 'samplingRevision', path),
      `${path}.samplingRevision`,
    ),
    permittedPurpose: purpose,
    maximumQuantity: parseQuantity(
      requireValue(source, 'maximumQuantity', path),
      `${path}.maximumQuantity`,
    ),
    validityDays: requiredInteger(source, 'validityDays', path, 1),
    requireCustomerEvidence: requiredBoolean(source, 'requireCustomerEvidence', path),
  };
}

function parsePayload(value: unknown, path: string): Payload {
  const source = asObject(value, path, PAYLOAD_KEYS);
  const family = requiredString(source, 'parameterFamily', path);
  if (family !== PARAMETER_FAMILY) {
    throw new InvalidArgument(`${path}.parameterFamily`, `must equal ${PARAMETER_FAMILY}`);
  }
  const base: Payload = {
    parameterFamily: PARAMETER_FAMILY,
    definition: parseDefinition(requireValue(source, 'definition', path), `${path}.definition`),
    parameters: parseParameters(requireValue(source, 'parameters', path), `${path}.parameters`),
  };
  const profileAdoptionId = optionalString(source, 'profileAdoptionId', path, { format: 'uuid' });
  const engineManifestRevisionId = optionalString(source, 'engineManifestRevisionId', path, {
    format: 'uuid',
  });
  return {
    ...base,
    ...(profileAdoptionId === undefined ? {} : { profileAdoptionId }),
    ...(engineManifestRevisionId === undefined ? {} : { engineManifestRevisionId }),
  };
}

export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  const source = asObject(input, 'request', REQUEST_KEYS);
  const schemaVersion = requiredString(source, 'schemaVersion', 'request');
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new InvalidArgument('request.schemaVersion', `must equal ${SCHEMA_VERSION}`);
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: requiredString(source, 'idempotencyKey', 'request', {
      minLength: 1,
      maxLength: 128,
    }),
    businessDate: requiredString(source, 'businessDate', 'request', { format: 'date' }),
    reason: requiredString(source, 'reason', 'request', { minLength: 1, maxLength: 2000 }),
    payload: parsePayload(requireValue(source, 'payload', 'request'), 'request.payload'),
  };
}

/* ------------------------------------------------------------------ *
 * repo 层（内存实现，可注入替换为真实 DB 适配器）
 * ------------------------------------------------------------------ */
export interface BusinessRuleRevisionRecord {
  readonly ruleRevisionId: string;
  readonly parameterFamily: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly parameters: Parameters;
  readonly version: string;
  readonly createdAt: Date;
}

export interface RuleRevisionControlRecord {
  readonly objectId: string;
  readonly version: string;
}

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly response: CreateDraftResponse;
}

export class QualityConcessionRepository {
  private readonly controls = new Map<string, RuleRevisionControlRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly revisions = new Map<string, BusinessRuleRevisionRecord>();

  constructor(private readonly newId: () => string = randomUUID) {}

  getControl(parameterFamily: string): RuleRevisionControlRecord | undefined {
    return this.controls.get(parameterFamily);
  }

  commitControlVersion(parameterFamily: string, version: string): RuleRevisionControlRecord {
    const existing = this.controls.get(parameterFamily);
    const record: RuleRevisionControlRecord = {
      objectId: existing === undefined ? this.newId() : existing.objectId,
      version,
    };
    this.controls.set(parameterFamily, record);
    return record;
  }

  createBusinessRuleRevision(input: {
    parameterFamily: string;
    businessDate: string;
    reason: string;
    parameters: Parameters;
    createdAt: Date;
  }): BusinessRuleRevisionRecord {
    const record: BusinessRuleRevisionRecord = {
      ruleRevisionId: this.newId(),
      parameterFamily: input.parameterFamily,
      businessDate: input.businessDate,
      reason: input.reason,
      parameters: input.parameters,
      version: '1',
      createdAt: input.createdAt,
    };
    this.revisions.set(record.ruleRevisionId, record);
    return record;
  }

  findRevision(ruleRevisionId: string): BusinessRuleRevisionRecord | undefined {
    return this.revisions.get(ruleRevisionId);
  }

  countRevisions(): number {
    return this.revisions.size;
  }

  getIdempotency(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.idempotency.get(idempotencyKey);
  }

  saveIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(record.idempotencyKey, record);
  }
}

/* ------------------------------------------------------------------ *
 * service + handler
 * ------------------------------------------------------------------ */
export interface HandlerDependencies {
  readonly repo?: QualityConcessionRepository;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const source = value as JsonObject;
    const keys = Object.keys(source)
      .filter((key) => source[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(source[key])}`).join(',')}}`;
  }
  const encoded = JSON.stringify(String(value));
  return encoded === undefined ? 'null' : encoded;
}

function hashRequest(request: CreateDraftRequest): string {
  const canonical = stableStringify({
    schemaVersion: request.schemaVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    payload: request.payload,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function formatDateTime(date: Date): string {
  const iso = date.toISOString();
  const millis = iso.slice(20, 23);
  return `${iso.slice(0, 19)}.${millis}000Z`;
}

export function handleCreateDraft(
  input: unknown,
  dependencies: HandlerDependencies = {},
): HandlerResult<CreateDraftResponse> {
  const newId = dependencies.newId ?? randomUUID;
  const repo = dependencies.repo ?? new QualityConcessionRepository(newId);
  const now = dependencies.now ?? (() => new Date());

  let request: CreateDraftRequest;
  try {
    request = parseCreateDraftRequest(input);
  } catch (error) {
    if (error instanceof InvalidArgument) {
      return fail('INVALID_ARGUMENT', error.message, { path: error.path });
    }
    return fail('INTERNAL', 'failed to validate request');
  }

  const requestHash = hashRequest(request);

  const replay = repo.getIdempotency(request.idempotencyKey);
  if (replay !== undefined) {
    if (replay.requestHash !== requestHash) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey already used with a different request body',
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return succeed({
      status: 'completed',
      receipt: { ...replay.response.receipt, replayed: true },
      result: replay.response.result,
    });
  }

  const control = repo.getControl(PARAMETER_FAMILY);
  const currentVersion = control === undefined ? '1' : control.version;
  const expectedVersion = request.payload.definition.expectedVersion;
  if (expectedVersion !== currentVersion) {
    return fail(
      'VERSION_CONFLICT',
      'definition.expectedVersion does not match the current rule revision control version',
      { expectedVersion, currentVersion },
    );
  }

  const createdAt = now();
  const revision = repo.createBusinessRuleRevision({
    parameterFamily: PARAMETER_FAMILY,
    businessDate: request.businessDate,
    reason: request.reason,
    parameters: request.payload.parameters,
    createdAt,
  });
  const committedControl = repo.commitControlVersion(
    PARAMETER_FAMILY,
    incrementDecimalString(currentVersion),
  );

  const affectedObjects: [AffectedObject, AffectedObject] = [
    {
      objectType: 'business_rule_revision',
      objectId: revision.ruleRevisionId,
      revisionRef: { kind: 'cas', committedVersion: revision.version },
    },
    {
      objectType: 'rule_revision_control',
      objectId: committedControl.objectId,
      revisionRef: { kind: 'cas', committedVersion: committedControl.version },
    },
  ];

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatDateTime(createdAt),
      resultKind: 'native_rule_authored',
      replayed: false,
      affectedObjects,
    },
    result: {
      ruleRevisionId: revision.ruleRevisionId,
      ruleVersion: revision.version,
    },
  };

  repo.saveIdempotency({ idempotencyKey: request.idempotencyKey, requestHash, response });
  return succeed(response);
}

export const createDraftHandler = handleCreateDraft;
