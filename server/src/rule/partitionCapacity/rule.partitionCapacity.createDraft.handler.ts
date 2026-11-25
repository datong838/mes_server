/**
 * rule.partitionCapacity.createDraft
 *
 * 分层：handler（入参校验 + 错误码编排） -> service（幂等 / CAS / 回执组装） -> repo（数据访问）。
 * 契约：cloud/contracts/schemas/rule.partitionCapacity.createDraft.{request,response}.schema.json
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.partitionCapacity.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const POSITIVE_BIGINT_PATTERN =
  /^(?:[1-9][0-9]{0,17}|9223372036854775807|[1-8][0-9]{18}|9[0-1][0-9]{17}|92[0-1][0-9]{16}|922[0-2][0-9]{15}|9223[0-2][0-9]{14}|92233[0-6][0-9]{13}|922337[0-1][0-9]{12}|92233720[0-2][0-9]{10}|922337203[0-5][0-9]{9}|9223372036[0-7][0-9]{8}|92233720368[0-4][0-9]{7}|922337203685[0-3][0-9]{6}|9223372036854[0-6][0-9]{5}|92233720368547[0-6][0-9]{4}|922337203685477[0-4][0-9]{3}|9223372036854775[0-7][0-9]{2}|922337203685477580[0-6])$/;

/* ------------------------------- 错误模型 ------------------------------- */

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'VERSION_CONFLICT'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiFailure {
  ok: false;
  error: ApiError;
}

/* ------------------------------- 请求类型 ------------------------------- */

export interface CreateDraftDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface MaintenancePolicyRevisionRef {
  id: string;
  expectedVersion: number;
}

export interface CreateDraftParameters {
  precreateDays: number;
  hotRetentionMonths: number;
  maximumActivePartitions: number;
  planningMemoryBudgetMb: number;
  missingPartition: 'block_and_alert';
  referencedHistoryHandling: 'retain_attached';
  maintenancePolicyRevision: MaintenancePolicyRevisionRef;
}

export interface CreateDraftScope {
  legalEntityIds: string[];
  siteIds: string[];
}

export interface CreateDraftPayload {
  parameterFamily: 'partitionCapacity';
  definition: CreateDraftDefinitionRef;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters: CreateDraftParameters;
  scope: CreateDraftScope;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
}

/* ------------------------------- 响应类型 ------------------------------- */

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: 'native_rule_authored';
  replayed: boolean;
  affectedObjects: [AffectedObject, AffectedObject];
}

export interface CreateDraftResultBody {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResultBody;
}

export interface ApiSuccess {
  ok: true;
  value: CreateDraftResponse;
}

export type ApiResult = ApiSuccess | ApiFailure;

/* --------------------------------- repo -------------------------------- */

export interface RuleDefinitionRecord {
  id: string;
  version: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: CreateDraftResponse;
}

export interface CreateDraftRepo {
  getDefinition(id: string): Promise<RuleDefinitionRecord | undefined>;
  compareAndSwapVersion(id: string, expectedVersion: string, nextVersion: string): Promise<boolean>;
  getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  putIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryCreateDraftRepo implements CreateDraftRepo {
  private readonly definitions = new Map<string, RuleDefinitionRecord>();
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();

  constructor(seedDefinitions: readonly RuleDefinitionRecord[] = []) {
    for (const definition of seedDefinitions) {
      this.definitions.set(definition.id, { id: definition.id, version: definition.version });
    }
  }

  async getDefinition(id: string): Promise<RuleDefinitionRecord | undefined> {
    const record = this.definitions.get(id);
    return record === undefined ? undefined : { id: record.id, version: record.version };
  }

  async compareAndSwapVersion(id: string, expectedVersion: string, nextVersion: string): Promise<boolean> {
    const current = this.definitions.get(id);
    if (current === undefined || current.version !== expectedVersion) {
      return false;
    }
    this.definitions.set(id, { id, version: nextVersion });
    return true;
  }

  async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const record = this.idempotencyRecords.get(idempotencyKey);
    if (record === undefined) {
      return undefined;
    }
    return {
      idempotencyKey: record.idempotencyKey,
      requestFingerprint: record.requestFingerprint,
      response: cloneJson(record.response),
    };
  }

  async putIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    this.idempotencyRecords.set(record.idempotencyKey, {
      idempotencyKey: record.idempotencyKey,
      requestFingerprint: record.requestFingerprint,
      response: cloneJson(record.response),
    });
  }

  /** 测试/排查辅助：读取当前规则定义版本（十进制字符串）。 */
  peekVersion(id: string): string | undefined {
    return this.definitions.get(id)?.version;
  }
}

/* ------------------------------ 通用工具 -------------------------------- */

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  issues: string[],
): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      issues.push(`${label} must not contain unknown property "${key}"`);
    }
  }
}

interface StringRule {
  min?: number;
  max?: number;
  pattern?: RegExp;
  label?: string;
}

function readString(
  source: Record<string, unknown>,
  key: string,
  issues: string[],
  rule: StringRule = {},
): string | undefined {
  const label = rule.label ?? key;
  const value = source[key];
  if (value === undefined) {
    issues.push(`${label} is required`);
    return undefined;
  }
  if (typeof value !== 'string') {
    issues.push(`${label} must be a string`);
    return undefined;
  }
  if (rule.min !== undefined && value.length < rule.min) {
    issues.push(`${label} must be at least ${rule.min} character(s) long`);
  }
  if (rule.max !== undefined && value.length > rule.max) {
    issues.push(`${label} must be at most ${rule.max} character(s) long`);
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    issues.push(`${label} has an invalid format`);
  }
  return value;
}

interface IntegerRule {
  min?: number;
  label?: string;
}

function readInteger(
  source: Record<string, unknown>,
  key: string,
  issues: string[],
  rule: IntegerRule = {},
): number | undefined {
  const label = rule.label ?? key;
  const value = source[key];
  if (value === undefined) {
    issues.push(`${label} is required`);
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    issues.push(`${label} must be an integer`);
    return undefined;
  }
  if (rule.min !== undefined && value < rule.min) {
    issues.push(`${label} must be greater than or equal to ${rule.min}`);
    return undefined;
  }
  return value;
}

interface UuidArrayRule {
  minItems: number;
  maxItems: number;
  label: string;
}

function readUuidArray(
  source: Record<string, unknown>,
  key: string,
  issues: string[],
  rule: UuidArrayRule,
): string[] | undefined {
  const value = source[key];
  if (value === undefined) {
    issues.push(`${rule.label} is required`);
    return undefined;
  }
  if (!Array.isArray(value)) {
    issues.push(`${rule.label} must be an array`);
    return undefined;
  }
  const items: unknown[] = value;
  if (items.length < rule.minItems) {
    issues.push(`${rule.label} must contain at least ${rule.minItems} item(s)`);
  }
  if (items.length > rule.maxItems) {
    issues.push(`${rule.label} must contain at most ${rule.maxItems} item(s)`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
      issues.push(`${rule.label}[${index}] must be a uuid`);
      continue;
    }
    if (seen.has(item)) {
      issues.push(`${rule.label}[${index}] must be unique`);
      continue;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function isIsoDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const [yearPart, monthPart, dayPart] = value.split('-');
  if (yearPart === undefined || monthPart === undefined || dayPart === undefined) {
    return false;
  }
  const year = Number.parseInt(yearPart, 10);
  const month = Number.parseInt(monthPart, 10);
  const day = Number.parseInt(dayPart, 10);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function formatMicroseconds(date: Date): string {
  const iso = date.toISOString();
  const separatorIndex = iso.indexOf('.');
  const head = iso.slice(0, separatorIndex);
  const millis = iso.slice(separatorIndex + 1, separatorIndex + 4);
  return `${head}.${millis}000Z`;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalize(entryValue)}`).join(',')}}`;
}

function fingerprintRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(canonicalize(request), 'utf8').digest('hex');
}

/* ------------------------------ 入参校验 -------------------------------- */

type ValidationResult = { ok: true; value: CreateDraftRequest } | { ok: false; issues: string[] };

function validateMaintenancePolicyRevision(
  raw: unknown,
  issues: string[],
): MaintenancePolicyRevisionRef | undefined {
  if (!isPlainObject(raw)) {
    issues.push('payload.parameters.maintenancePolicyRevision must be an object');
    return undefined;
  }
  rejectUnknownKeys(raw, ['id', 'expectedVersion'], 'payload.parameters.maintenancePolicyRevision', issues);
  const id = readString(raw, 'id', issues, {
    pattern: UUID_PATTERN,
    label: 'payload.parameters.maintenancePolicyRevision.id',
  });
  const expectedVersion = readInteger(raw, 'expectedVersion', issues, {
    min: 1,
    label: 'payload.parameters.maintenancePolicyRevision.expectedVersion',
  });
  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function validateParameters(raw: unknown, issues: string[]): CreateDraftParameters | undefined {
  if (!isPlainObject(raw)) {
    issues.push('payload.parameters must be an object');
    return undefined;
  }
  rejectUnknownKeys(
    raw,
    [
      'precreateDays',
      'hotRetentionMonths',
      'maximumActivePartitions',
      'planningMemoryBudgetMb',
      'missingPartition',
      'referencedHistoryHandling',
      'maintenancePolicyRevision',
    ],
    'payload.parameters',
    issues,
  );
  const precreateDays = readInteger(raw, 'precreateDays', issues, {
    min: 1,
    label: 'payload.parameters.precreateDays',
  });
  const hotRetentionMonths = readInteger(raw, 'hotRetentionMonths', issues, {
    min: 1,
    label: 'payload.parameters.hotRetentionMonths',
  });
  const maximumActivePartitions = readInteger(raw, 'maximumActivePartitions', issues, {
    min: 1,
    label: 'payload.parameters.maximumActivePartitions',
  });
  const planningMemoryBudgetMb = readInteger(raw, 'planningMemoryBudgetMb', issues, {
    min: 1,
    label: 'payload.parameters.planningMemoryBudgetMb',
  });
  if (raw.missingPartition !== 'block_and_alert') {
    issues.push('payload.parameters.missingPartition must equal "block_and_alert"');
  }
  if (raw.referencedHistoryHandling !== 'retain_attached') {
    issues.push('payload.parameters.referencedHistoryHandling must equal "retain_attached"');
  }
  const maintenancePolicyRevision = validateMaintenancePolicyRevision(raw.maintenancePolicyRevision, issues);
  if (
    precreateDays === undefined ||
    hotRetentionMonths === undefined ||
    maximumActivePartitions === undefined ||
    planningMemoryBudgetMb === undefined ||
    maintenancePolicyRevision === undefined
  ) {
    return undefined;
  }
  return {
    precreateDays,
    hotRetentionMonths,
    maximumActivePartitions,
    planningMemoryBudgetMb,
    missingPartition: 'block_and_alert',
    referencedHistoryHandling: 'retain_attached',
    maintenancePolicyRevision,
  };
}

function validateScope(raw: unknown, issues: string[]): CreateDraftScope | undefined {
  if (!isPlainObject(raw)) {
    issues.push('payload.scope must be an object');
    return undefined;
  }
  rejectUnknownKeys(raw, ['legalEntityIds', 'siteIds'], 'payload.scope', issues);
  const legalEntityIds = readUuidArray(raw, 'legalEntityIds', issues, {
    minItems: 1,
    maxItems: 500,
    label: 'payload.scope.legalEntityIds',
  });
  const siteIds = readUuidArray(raw, 'siteIds', issues, {
    minItems: 0,
    maxItems: 500,
    label: 'payload.scope.siteIds',
  });
  if (legalEntityIds === undefined || siteIds === undefined) {
    return undefined;
  }
  return { legalEntityIds, siteIds };
}

function validateDefinition(raw: unknown, issues: string[]): CreateDraftDefinitionRef | undefined {
  if (!isPlainObject(raw)) {
    issues.push('payload.definition must be an object');
    return undefined;
  }
  rejectUnknownKeys(raw, ['id', 'expectedVersion'], 'payload.definition', issues);
  const id = readString(raw, 'id', issues, { pattern: UUID_PATTERN, label: 'payload.definition.id' });
  const expectedVersion = readString(raw, 'expectedVersion', issues, {
    min: 1,
    max: 19,
    pattern: POSITIVE_BIGINT_PATTERN,
    label: 'payload.definition.expectedVersion',
  });
  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function validatePayload(raw: unknown, issues: string[]): CreateDraftPayload | undefined {
  if (!isPlainObject(raw)) {
    issues.push('payload must be an object');
    return undefined;
  }
  rejectUnknownKeys(
    raw,
    ['parameterFamily', 'definition', 'profileAdoptionId', 'engineManifestRevisionId', 'parameters', 'scope'],
    'payload',
    issues,
  );
  if (raw.parameterFamily !== 'partitionCapacity') {
    issues.push('payload.parameterFamily must equal "partitionCapacity"');
  }
  const definition = validateDefinition(raw.definition, issues);
  const parameters = validateParameters(raw.parameters, issues);
  const scope = validateScope(raw.scope, issues);
  let profileAdoptionId: string | undefined;
  if (raw.profileAdoptionId !== undefined) {
    profileAdoptionId = readString(raw, 'profileAdoptionId', issues, {
      pattern: UUID_PATTERN,
      label: 'payload.profileAdoptionId',
    });
  }
  let engineManifestRevisionId: string | undefined;
  if (raw.engineManifestRevisionId !== undefined) {
    engineManifestRevisionId = readString(raw, 'engineManifestRevisionId', issues, {
      pattern: UUID_PATTERN,
      label: 'payload.engineManifestRevisionId',
    });
  }
  if (definition === undefined || parameters === undefined || scope === undefined) {
    return undefined;
  }
  const payload: CreateDraftPayload = {
    parameterFamily: 'partitionCapacity',
    definition,
    parameters,
    scope,
  };
  if (profileAdoptionId !== undefined) {
    payload.profileAdoptionId = profileAdoptionId;
  }
  if (engineManifestRevisionId !== undefined) {
    payload.engineManifestRevisionId = engineManifestRevisionId;
  }
  return payload;
}

export function validateCreateDraftRequest(raw: unknown): ValidationResult {
  const issues: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: ['request body must be a JSON object'] };
  }
  rejectUnknownKeys(raw, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], 'request', issues);
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push(`schemaVersion must equal "${SCHEMA_VERSION}"`);
  }
  const idempotencyKey = readString(raw, 'idempotencyKey', issues, { min: 1, max: 128 });
  const businessDate = readString(raw, 'businessDate', issues, { min: 10, max: 10 });
  if (businessDate !== undefined && !isIsoDate(businessDate)) {
    issues.push('businessDate must be a valid calendar date formatted YYYY-MM-DD');
  }
  const reason = readString(raw, 'reason', issues, { min: 1, max: 2000 });
  const payload = validatePayload(raw.payload, issues);
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  if (idempotencyKey === undefined || businessDate === undefined || reason === undefined || payload === undefined) {
    return { ok: false, issues: ['request failed schema validation'] };
  }
  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      payload,
    },
  };
}

/* -------------------------------- service ------------------------------- */

export interface CreateDraftDeps {
  repo: CreateDraftRepo;
  clock: () => Date;
  newId: () => string;
}

function failure(code: ApiErrorCode, message: string, details?: Record<string, unknown>): ApiFailure {
  return details === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, details } };
}

function assertResponseInvariants(response: CreateDraftResponse): void {
  const kinds = response.receipt.affectedObjects.map((object) => object.objectType).sort();
  if (kinds.length !== 2 || kinds[0] !== 'business_rule_revision' || kinds[1] !== 'rule_revision_control') {
    throw new Error('affectedObjects must contain exactly one business_rule_revision and one rule_revision_control');
  }
  for (const object of response.receipt.affectedObjects) {
    if (!POSITIVE_BIGINT_PATTERN.test(object.revisionRef.committedVersion)) {
      throw new Error('affectedObjects revisionRef.committedVersion must be a positive BIGINT decimal string');
    }
  }
}

export async function createDraftService(
  request: CreateDraftRequest,
  deps: CreateDraftDeps,
): Promise<ApiResult> {
  const fingerprint = fingerprintRequest(request);
  const existing = await deps.repo.getIdempotencyRecord(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.requestFingerprint !== fingerprint) {
      return failure(
        'IDEMPOTENCY_KEY_REUSED',
        'idempotencyKey was already used with a different request payload',
        { idempotencyKey: request.idempotencyKey },
      );
    }
    const replayed = cloneJson(existing.response);
    replayed.receipt.replayed = true;
    return { ok: true, value: replayed };
  }

  const definitionId = request.payload.definition.id;
  const expectedVersion = request.payload.definition.expectedVersion;
  const definition = await deps.repo.getDefinition(definitionId);
  if (definition === undefined) {
    return failure('NOT_FOUND', `rule definition ${definitionId} was not found`, { definitionId });
  }
  if (definition.version !== expectedVersion) {
    return failure('VERSION_CONFLICT', 'rule definition version does not match expectedVersion', {
      definitionId,
      expectedVersion,
      actualVersion: definition.version,
    });
  }

  const committedVersion = (BigInt(expectedVersion) + 1n).toString();
  const swapped = await deps.repo.compareAndSwapVersion(definitionId, expectedVersion, committedVersion);
  if (!swapped) {
    return failure('VERSION_CONFLICT', 'rule definition version changed concurrently', {
      definitionId,
      expectedVersion,
    });
  }

  const ruleRevisionId = deps.newId();
  const ruleRevisionControlId = deps.newId();
  const controlCommittedVersion = '1';

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: deps.newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatMicroseconds(deps.clock()),
      resultKind: 'native_rule_authored',
      replayed: false,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: ruleRevisionId,
          revisionRef: { kind: 'cas', committedVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: ruleRevisionControlId,
          revisionRef: { kind: 'cas', committedVersion: controlCommittedVersion },
        },
      ],
    },
    result: { ruleRevisionId, ruleVersion: committedVersion },
  };

  assertResponseInvariants(response);

  await deps.repo.putIdempotencyRecord({
    idempotencyKey: request.idempotencyKey,
    requestFingerprint: fingerprint,
    response: cloneJson(response),
  });

  return { ok: true, value: response };
}

/* -------------------------------- handler ------------------------------- */

let defaultDeps: CreateDraftDeps | undefined;

function getDefaultDeps(): CreateDraftDeps {
  if (defaultDeps === undefined) {
    defaultDeps = {
      repo: new InMemoryCreateDraftRepo(),
      clock: () => new Date(),
      newId: () => randomUUID(),
    };
  }
  return defaultDeps;
}

export async function createDraftHandler(
  rawInput: unknown,
  overrides?: Partial<CreateDraftDeps>,
): Promise<ApiResult> {
  const validation = validateCreateDraftRequest(rawInput);
  if (!validation.ok) {
    return failure('INVALID_ARGUMENT', 'request failed schema validation', { issues: validation.issues });
  }
  const base = getDefaultDeps();
  const deps: CreateDraftDeps = {
    repo: overrides?.repo ?? base.repo,
    clock: overrides?.clock ?? base.clock,
    newId: overrides?.newId ?? base.newId,
  };
  try {
    return await createDraftService(validation.value, deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unexpected error';
    return failure('INTERNAL_ERROR', message);
  }
}

export default createDraftHandler;
