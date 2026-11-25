import { randomUUID } from 'node:crypto';

/* ============================================================================
 * rule.quality_applicability.createDraft
 * handler (validation + orchestration) / service (business) / repo (storage)
 * are co-located in this file, but each concern is clearly separated.
 * ========================================================================== */

export const COMMAND_CODE = 'rule.quality_applicability.createDraft' as const;
export const REQUEST_SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const PARAMETER_FAMILY = 'quality_applicability' as const;
export const POLICY_SCHEMA_VERSION = 'quality.applicability-policy.1' as const;
export const BIGINT_MAX_DECIMAL = '9223372036854775807' as const;

export const RULE_ORIGINS = [
  'national',
  'internal',
  'customer',
  'industry',
  'enterprise',
  'regulation',
] as const;
export type RuleOrigin = (typeof RULE_ORIGINS)[number];

export const CONDITION_FIELDS = [
  'siteId',
  'operationTypeId',
  'partnerId',
  'itemId',
  'characteristicRevisionId',
] as const;
export type ConditionField = (typeof CONDITION_FIELDS)[number];

export const CONDITION_OPERATORS = ['eq', 'in'] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

/* --------------------------------------------------------------------------
 * Error / result envelope
 * ------------------------------------------------------------------------ */

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: unknown;
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: HandlerError };

function fail<T = never>(code: ErrorCode, message: string, details?: unknown): Result<T> {
  if (details === undefined) {
    return { ok: false, error: { code, message } };
  }
  return { ok: false, error: { code, message, details } };
}

/* --------------------------------------------------------------------------
 * Request DTOs (mirror of the frozen request schema)
 * ------------------------------------------------------------------------ */

export interface CreateDraftDefinition {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface ConditionDto {
  readonly field: ConditionField;
  readonly operator: ConditionOperator;
  readonly values: readonly string[];
}

export interface RuleDto {
  readonly ruleKey: string;
  readonly standardOrigins: readonly RuleOrigin[];
  readonly whenAll: readonly ConditionDto[];
  readonly applicable: boolean;
  readonly priority: number;
  readonly mandatory: boolean;
}

export interface ParametersDto {
  readonly schemaVersion: typeof POLICY_SCHEMA_VERSION;
  readonly unmatched: 'conflict';
  readonly rules: readonly RuleDto[];
}

export interface CreateDraftPayload {
  readonly parameterFamily: typeof PARAMETER_FAMILY;
  readonly definition: CreateDraftDefinition;
  readonly profileAdoptionId?: string;
  readonly engineManifestRevisionId?: string;
  readonly parameters: ParametersDto;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: CreateDraftPayload;
}

/* --------------------------------------------------------------------------
 * Response DTOs (mirror of the frozen response schema)
 * ------------------------------------------------------------------------ */

export type AffectedObjectType = 'business_rule_revision' | 'rule_revision_control';

export interface RevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface AffectedObject {
  readonly objectType: AffectedObjectType;
  readonly objectId: string;
  readonly revisionRef: RevisionRef;
}

export interface CreateDraftReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly completedAt: string;
  readonly resultKind: 'native_rule_authored';
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface CreateDraftResultDto {
  readonly ruleRevisionId: string;
  readonly ruleVersion: string;
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CreateDraftReceipt;
  readonly result: CreateDraftResultDto;
}

/* --------------------------------------------------------------------------
 * Validation primitives
 * ------------------------------------------------------------------------ */

interface FieldIssue {
  readonly path: string;
  readonly message: string;
}

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BIGINT_DECIMAL_PATTERN = /^[1-9][0-9]{0,18}$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

/** Decimal string comparison for positive BIGINT values (no JS number/BigInt needed). */
export function compareDecimal(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Increments a positive decimal BIGINT string by one. */
export function incrementDecimal(value: string): string {
  const digits: number[] = [];
  for (const char of value) digits.push(char.charCodeAt(0) - 48);
  let index = digits.length - 1;
  let carry = 1;
  while (index >= 0 && carry > 0) {
    const next = (digits[index] ?? 0) + carry;
    digits[index] = next % 10;
    carry = next >= 10 ? 1 : 0;
    index -= 1;
  }
  const result = digits.join('');
  return carry > 0 ? `1${result}` : result;
}

function isPositiveBigintString(value: string): boolean {
  if (!BIGINT_DECIMAL_PATTERN.test(value)) return false;
  return compareDecimal(value, BIGINT_MAX_DECIMAL) <= 0;
}

/** Renders a Date as `YYYY-MM-DDTHH:mm:ss.SSSSSSZ` (microsecond precision). */
export function formatTimestamp(date: Date): string {
  const iso = date.toISOString();
  const datePart = iso.slice(0, 10);
  const timePart = iso.slice(11, 19);
  const millis = iso.slice(20, 23);
  return `${datePart}T${timePart}.${millis}000Z`;
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  issues: FieldIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${basePath}/${key}`, message: 'unexpected property' });
    }
  }
}

function readString(
  value: unknown,
  path: string,
  min: number,
  max: number,
  issues: FieldIssue[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (value.length < min || value.length > max) {
    issues.push({ path, message: `length must be between ${min} and ${max}` });
    return undefined;
  }
  return value;
}

function readUuid(value: unknown, path: string, issues: FieldIssue[]): string | undefined {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    issues.push({ path, message: 'must be a uuid string' });
    return undefined;
  }
  return value;
}

function readVersion(value: unknown, path: string, issues: FieldIssue[]): string | undefined {
  if (typeof value !== 'string' || !isPositiveBigintString(value)) {
    issues.push({ path, message: 'must be the decimal string of a positive signed BIGINT' });
    return undefined;
  }
  return value;
}

function readDate(value: unknown, path: string, issues: FieldIssue[]): string | undefined {
  if (typeof value !== 'string' || !isIsoDate(value)) {
    issues.push({ path, message: 'must be an ISO date string (YYYY-MM-DD)' });
    return undefined;
  }
  return value;
}

function readBoolean(value: unknown, path: string, issues: FieldIssue[]): boolean | undefined {
  if (typeof value !== 'boolean') {
    issues.push({ path, message: 'must be a boolean' });
    return undefined;
  }
  return value;
}

function readInt32(value: unknown, path: string, issues: FieldIssue[]): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
    issues.push({ path, message: 'must be a 32-bit signed integer' });
    return undefined;
  }
  return value;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: FieldIssue[],
): T | undefined {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    issues.push({ path, message: `must be one of ${allowed.join('|')}` });
    return undefined;
  }
  return value as T;
}

/* --------------------------------------------------------------------------
 * Nested payload validation
 * ------------------------------------------------------------------------ */

function parseOrigins(value: unknown, path: string, issues: FieldIssue[]): RuleOrigin[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path, message: 'must be an array' });
    return undefined;
  }
  if (value.length < 1) {
    issues.push({ path, message: 'must contain at least 1 item' });
    return undefined;
  }
  const seen = new Set<string>();
  const origins: RuleOrigin[] = [];
  let valid = true;
  value.forEach((raw, index) => {
    const origin = readEnum(raw, RULE_ORIGINS, `${path}/${index}`, issues);
    if (origin === undefined) {
      valid = false;
      return;
    }
    if (seen.has(origin)) {
      issues.push({ path: `${path}/${index}`, message: 'must be unique' });
      valid = false;
      return;
    }
    seen.add(origin);
    origins.push(origin);
  });
  return valid ? origins : undefined;
}

function parseUuidList(value: unknown, path: string, issues: FieldIssue[]): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path, message: 'must be an array' });
    return undefined;
  }
  if (value.length < 1 || value.length > 1000) {
    issues.push({ path, message: 'must contain between 1 and 1000 items' });
    return undefined;
  }
  const seen = new Set<string>();
  const values: string[] = [];
  let valid = true;
  value.forEach((raw, index) => {
    const uuid = readUuid(raw, `${path}/${index}`, issues);
    if (uuid === undefined) {
      valid = false;
      return;
    }
    if (seen.has(uuid)) {
      issues.push({ path: `${path}/${index}`, message: 'must be unique' });
      valid = false;
      return;
    }
    seen.add(uuid);
    values.push(uuid);
  });
  return valid ? values : undefined;
}

function parseCondition(raw: unknown, path: string, issues: FieldIssue[]): ConditionDto | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  rejectUnknownKeys(raw, ['field', 'operator', 'values'], path, issues);
  const field = readEnum(raw.field, CONDITION_FIELDS, `${path}/field`, issues);
  const operator = readEnum(raw.operator, CONDITION_OPERATORS, `${path}/operator`, issues);
  const values = parseUuidList(raw.values, `${path}/values`, issues);
  if (field === undefined || operator === undefined || values === undefined) {
    return undefined;
  }
  if (operator === 'eq' && values.length > 1) {
    issues.push({ path: `${path}/values`, message: 'must contain exactly 1 item when operator is "eq"' });
    return undefined;
  }
  return { field, operator, values };
}

function parseConditions(value: unknown, path: string, issues: FieldIssue[]): ConditionDto[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path, message: 'must be an array' });
    return undefined;
  }
  if (value.length > 1000) {
    issues.push({ path, message: 'must contain at most 1000 items' });
    return undefined;
  }
  const conditions: ConditionDto[] = [];
  let valid = true;
  value.forEach((raw, index) => {
    const condition = parseCondition(raw, `${path}/${index}`, issues);
    if (condition === undefined) valid = false;
    else conditions.push(condition);
  });
  return valid ? conditions : undefined;
}

function parseRule(raw: unknown, path: string, issues: FieldIssue[]): RuleDto | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  rejectUnknownKeys(raw, ['ruleKey', 'standardOrigins', 'whenAll', 'applicable', 'priority', 'mandatory'], path, issues);
  const ruleKey = readString(raw.ruleKey, `${path}/ruleKey`, 1, 128, issues);
  const standardOrigins = parseOrigins(raw.standardOrigins, `${path}/standardOrigins`, issues);
  const whenAll = parseConditions(raw.whenAll, `${path}/whenAll`, issues);
  const applicable = readBoolean(raw.applicable, `${path}/applicable`, issues);
  const mandatory =
    raw.mandatory === undefined ? false : readBoolean(raw.mandatory, `${path}/mandatory`, issues);
  const priority = raw.priority === undefined ? 0 : readInt32(raw.priority, `${path}/priority`, issues);
  if (
    ruleKey === undefined ||
    standardOrigins === undefined ||
    whenAll === undefined ||
    applicable === undefined ||
    mandatory === undefined ||
    priority === undefined
  ) {
    return undefined;
  }
  return { ruleKey, standardOrigins, whenAll, applicable, priority, mandatory };
}

function parseRules(value: unknown, issues: FieldIssue[]): RuleDto[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path: '/payload/parameters/rules', message: 'must be an array' });
    return undefined;
  }
  if (value.length > 1000) {
    issues.push({ path: '/payload/parameters/rules', message: 'must contain at most 1000 items' });
    return undefined;
  }
  const rules: RuleDto[] = [];
  let valid = true;
  value.forEach((raw, index) => {
    const rule = parseRule(raw, `/payload/parameters/rules/${index}`, issues);
    if (rule === undefined) valid = false;
    else rules.push(rule);
  });
  return valid ? rules : undefined;
}

function parseParameters(params: Record<string, unknown>, issues: FieldIssue[]): ParametersDto | undefined {
  rejectUnknownKeys(params, ['schemaVersion', 'unmatched', 'rules'], '/payload/parameters', issues);
  if (params.schemaVersion !== POLICY_SCHEMA_VERSION) {
    issues.push({
      path: '/payload/parameters/schemaVersion',
      message: `must be "${POLICY_SCHEMA_VERSION}"`,
    });
  }
  if (params.unmatched !== 'conflict') {
    issues.push({ path: '/payload/parameters/unmatched', message: 'must be "conflict"' });
  }
  const rules = parseRules(params.rules, issues);
  if (rules === undefined) return undefined;
  return { schemaVersion: POLICY_SCHEMA_VERSION, unmatched: 'conflict', rules };
}

function parsePayload(
  payload: Record<string, unknown>,
  issues: FieldIssue[],
): CreateDraftPayload | undefined {
  rejectUnknownKeys(
    payload,
    ['parameterFamily', 'definition', 'profileAdoptionId', 'engineManifestRevisionId', 'parameters'],
    '/payload',
    issues,
  );

  if (payload.parameterFamily !== PARAMETER_FAMILY) {
    issues.push({
      path: '/payload/parameterFamily',
      message: `must be "${PARAMETER_FAMILY}"`,
    });
  }

  let definition: CreateDraftDefinition | undefined;
  if (!isPlainObject(payload.definition)) {
    issues.push({ path: '/payload/definition', message: 'must be an object' });
  } else {
    const rawDefinition = payload.definition;
    rejectUnknownKeys(rawDefinition, ['id', 'expectedVersion'], '/payload/definition', issues);
    const id = readUuid(rawDefinition.id, '/payload/definition/id', issues);
    const expectedVersion = readVersion(
      rawDefinition.expectedVersion,
      '/payload/definition/expectedVersion',
      issues,
    );
    if (id !== undefined && expectedVersion !== undefined) {
      definition = { id, expectedVersion };
    }
  }

  const profileAdoptionId =
    payload.profileAdoptionId === undefined
      ? undefined
      : readUuid(payload.profileAdoptionId, '/payload/profileAdoptionId', issues);
  const engineManifestRevisionId =
    payload.engineManifestRevisionId === undefined
      ? undefined
      : readUuid(payload.engineManifestRevisionId, '/payload/engineManifestRevisionId', issues);

  let parameters: ParametersDto | undefined;
  if (!isPlainObject(payload.parameters)) {
    issues.push({ path: '/payload/parameters', message: 'must be an object' });
  } else {
    parameters = parseParameters(payload.parameters, issues);
  }

  if (definition === undefined || parameters === undefined) {
    return undefined;
  }

  return {
    parameterFamily: PARAMETER_FAMILY,
    definition,
    parameters,
    ...(profileAdoptionId !== undefined ? { profileAdoptionId } : {}),
    ...(engineManifestRevisionId !== undefined ? { engineManifestRevisionId } : {}),
  };
}

/**
 * Validates an untrusted request body against the frozen
 * `rule.quality_applicability.createDraft.request` contract.
 */
export function validateCreateDraftRequest(input: unknown): Result<CreateDraftRequest> {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }

  const issues: FieldIssue[] = [];
  rejectUnknownKeys(
    input,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'],
    '',
    issues,
  );

  if (input.schemaVersion !== REQUEST_SCHEMA_VERSION) {
    issues.push({
      path: '/schemaVersion',
      message: `must be "${REQUEST_SCHEMA_VERSION}"`,
    });
  }

  const idempotencyKey = readString(input.idempotencyKey, '/idempotencyKey', 1, 128, issues);
  const businessDate = readDate(input.businessDate, '/businessDate', issues);
  const reason = readString(input.reason, '/reason', 1, 2000, issues);

  let payload: CreateDraftPayload | undefined;
  if (!isPlainObject(input.payload)) {
    issues.push({ path: '/payload', message: 'must be an object' });
  } else {
    payload = parsePayload(input.payload, issues);
  }

  if (
    issues.length > 0 ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    payload === undefined
  ) {
    return fail('INVALID_ARGUMENT', 'request failed schema validation', issues);
  }

  return {
    ok: true,
    value: { schemaVersion: REQUEST_SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload },
  };
}

/* --------------------------------------------------------------------------
 * Repo layer
 * ------------------------------------------------------------------------ */

export interface RuleRevisionRecord {
  readonly ruleRevisionId: string;
  readonly ruleVersion: string;
  readonly definitionId: string;
  readonly expectedVersion: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly profileAdoptionId?: string;
  readonly engineManifestRevisionId?: string;
  readonly parameters: ParametersDto;
  readonly createdAt: string;
}

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly response: CreateDraftResponse;
  readonly ruleRevisionId: string;
}

export interface RuleStore {
  getDefinitionVersion(definitionId: string): Promise<string | undefined>;
  saveRevision(record: RuleRevisionRecord): Promise<void>;
  findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<boolean>;
}

export class CasConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CasConflictError';
  }
}

export class InMemoryRuleStore implements RuleStore {
  private readonly definitionVersions = new Map<string, string>();
  private readonly revisions = new Map<string, RuleRevisionRecord>();
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();

  seedDefinition(definitionId: string, version: string): void {
    this.definitionVersions.set(definitionId, version);
  }

  async getDefinitionVersion(definitionId: string): Promise<string | undefined> {
    return this.definitionVersions.get(definitionId);
  }

  async saveRevision(record: RuleRevisionRecord): Promise<void> {
    const current = this.definitionVersions.get(record.definitionId);
    if (current === undefined) {
      throw new CasConflictError(`rule definition ${record.definitionId} no longer exists`);
    }
    if (current !== record.expectedVersion) {
      throw new CasConflictError(
        `stale expectedVersion ${record.expectedVersion}, current version is ${current}`,
      );
    }
    this.definitionVersions.set(record.definitionId, record.ruleVersion);
    this.revisions.set(record.ruleRevisionId, record);
  }

  async findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotencyRecords.get(idempotencyKey);
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<boolean> {
    if (this.idempotencyRecords.has(record.idempotencyKey)) return false;
    this.idempotencyRecords.set(record.idempotencyKey, record);
    return true;
  }

  async getRevision(ruleRevisionId: string): Promise<RuleRevisionRecord | undefined> {
    return this.revisions.get(ruleRevisionId);
  }
}

/* --------------------------------------------------------------------------
 * Fingerprint (stable, order-insensitive JSON)
 * ------------------------------------------------------------------------ */

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export function fingerprintOf(request: CreateDraftRequest): string {
  return JSON.stringify(canonicalize(request));
}

/* --------------------------------------------------------------------------
 * Handler / service
 * ------------------------------------------------------------------------ */

export interface HandlerDeps {
  readonly store: RuleStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type CreateDraftHandler = (rawInput: unknown) => Promise<Result<CreateDraftResponse>>;

function replayOrConflict(
  existing: IdempotencyRecord,
  fingerprint: string,
  idempotencyKey: string,
): Result<CreateDraftResponse> {
  if (existing.requestFingerprint !== fingerprint) {
    return fail(
      'IDEMPOTENCY_CONFLICT',
      `idempotency key "${idempotencyKey}" was already used with a different request payload`,
    );
  }
  return {
    ok: true,
    value: {
      ...existing.response,
      receipt: { ...existing.response.receipt, replayed: true },
    },
  };
}

export function createCreateDraftHandler(deps: HandlerDeps): CreateDraftHandler {
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  return async function createDraft(rawInput: unknown): Promise<Result<CreateDraftResponse>> {
    /* 1) handler: input validation */
    const validated = validateCreateDraftRequest(rawInput);
    if (!validated.ok) return validated;
    const request = validated.value;
    const fingerprint = fingerprintOf(request);

    /* 2) service: idempotent replay */
    const existing = await deps.store.findIdempotencyRecord(request.idempotencyKey);
    if (existing !== undefined) {
      return replayOrConflict(existing, fingerprint, request.idempotencyKey);
    }

    /* 3) service: business rules (CAS precondition) */
    const { id: definitionId, expectedVersion } = request.payload.definition;
    const currentVersion = await deps.store.getDefinitionVersion(definitionId);
    if (currentVersion === undefined) {
      return fail('NOT_FOUND', `rule definition ${definitionId} was not found`);
    }
    if (currentVersion !== expectedVersion) {
      return fail(
        'VERSION_CONFLICT',
        `expectedVersion ${expectedVersion} does not match the current version ${currentVersion}`,
      );
    }
    if (compareDecimal(currentVersion, BIGINT_MAX_DECIMAL) >= 0) {
      return fail('VERSION_CONFLICT', 'rule definition version space is exhausted');
    }

    const committedVersion = incrementDecimal(currentVersion);
    const ruleRevisionId = newId();
    const controlId = newId();
    const receiptId = newId();
    const completedAt = formatTimestamp(now());

    const revisionRecord: RuleRevisionRecord = {
      ruleRevisionId,
      ruleVersion: committedVersion,
      definitionId,
      expectedVersion,
      businessDate: request.businessDate,
      reason: request.reason,
      parameters: request.payload.parameters,
      createdAt: completedAt,
      ...(request.payload.profileAdoptionId !== undefined
        ? { profileAdoptionId: request.payload.profileAdoptionId }
        : {}),
      ...(request.payload.engineManifestRevisionId !== undefined
        ? { engineManifestRevisionId: request.payload.engineManifestRevisionId }
        : {}),
    };

    const revisionObject: AffectedObject = {
      objectType: 'business_rule_revision',
      objectId: ruleRevisionId,
      revisionRef: { kind: 'cas', committedVersion },
    };
    const controlObject: AffectedObject = {
      objectType: 'rule_revision_control',
      objectId: controlId,
      revisionRef: { kind: 'cas', committedVersion },
    };

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        completedAt,
        resultKind: 'native_rule_authored',
        replayed: false,
        affectedObjects: [revisionObject, controlObject],
      },
      result: { ruleRevisionId, ruleVersion: committedVersion },
    };

    /* 4) repo: CAS write */
    try {
      await deps.store.saveRevision(revisionRecord);
    } catch (error) {
      if (error instanceof CasConflictError) {
        return fail('VERSION_CONFLICT', error.message);
      }
      return fail('INTERNAL', error instanceof Error ? error.message : 'unexpected storage failure');
    }

    const stored = await deps.store.saveIdempotencyRecord({
      idempotencyKey: request.idempotencyKey,
      requestFingerprint: fingerprint,
      response,
      ruleRevisionId,
    });
    if (!stored) {
      const raced = await deps.store.findIdempotencyRecord(request.idempotencyKey);
      if (raced !== undefined) {
        return replayOrConflict(raced, fingerprint, request.idempotencyKey);
      }
    }

    return { ok: true, value: response };
  };
}

/** Default wiring (in-memory store) so the command can be mounted directly. */
export const defaultRuleStore = new InMemoryRuleStore();
export const handleCreateDraft: CreateDraftHandler = createCreateDraftHandler({
  store: defaultRuleStore,
});
