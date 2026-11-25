/**
 * rule.exposureRisk.createDraft
 *
 * handler (input validation + orchestration) / service (draft authoring business rules)
 * / repo (idempotency command store) are co-located in this module. Every failure path
 * carries an explicit error code so the HTTP adapter can map status + body directly.
 *
 * Frozen contract:
 *   cloud/contracts/schemas/rule.exposureRisk.createDraft.request.schema.json
 *   cloud/contracts/schemas/rule.exposureRisk.createDraft.response.schema.json
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.exposureRisk.createDraft' as const;
export const SCHEMA_VERSION = 'u24-exposure-rule-authoring.design.1' as const;
export const PARAMETER_FAMILY = 'exposureRisk' as const;

export const ERROR_CODES = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  VERSION_OVERFLOW: 'VERSION_OVERFLOW',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export interface CommandError {
  code: ErrorCode;
  message: string;
  issues?: ValidationIssue[];
}

export type HandlerResult<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number; body: CommandError };

/* ------------------------------------------------------------------ *
 * Request shape (mirrors the frozen request schema)
 * ------------------------------------------------------------------ */

export interface RuleDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface BaselineRevisionRef {
  id: string;
  contentDigest: string;
}

export interface CreateDraftPayload {
  parameterFamily: typeof PARAMETER_FAMILY;
  definition: RuleDefinitionRef;
  profileAdoptionId: string;
  engineManifestRevisionId: string;
  parameters: Record<string, unknown>;
  scope: Record<string, unknown>;
  baselineRevision?: BaselineRevisionRef;
  sourceEvidenceRevisionIds: string[];
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
}

/* ------------------------------------------------------------------ *
 * Response shape (mirrors the frozen response schema)
 * ------------------------------------------------------------------ */

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export type AffectedObjectType = 'business_rule_revision' | 'rule_revision_control';

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: 'native_rule_authored';
  replayed: boolean;
  affectedObjects: AffectedObject[];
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

/* ------------------------------------------------------------------ *
 * Repo: idempotency command store
 * ------------------------------------------------------------------ */

export interface CommandRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface CommandStore {
  get(idempotencyKey: string): CommandRecord | undefined;
  /** Inserts only when absent; returns the record that is actually stored. */
  putIfAbsent(idempotencyKey: string, record: CommandRecord): CommandRecord;
}

export function createInMemoryCommandStore(): CommandStore {
  const records = new Map<string, CommandRecord>();
  return {
    get(idempotencyKey) {
      return records.get(idempotencyKey);
    },
    putIfAbsent(idempotencyKey, record) {
      const existing = records.get(idempotencyKey);
      if (existing !== undefined) {
        return existing;
      }
      records.set(idempotencyKey, record);
      return record;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Validation primitives
 * ------------------------------------------------------------------ */

const BIGINT_MAX_DECIMAL = '9223372036854775807';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;
const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const TOP_LEVEL_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
];

const PAYLOAD_KEYS: readonly string[] = [
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
  'scope',
  'baselineRevision',
  'sourceEvidenceRevisionIds',
];

const DEFINITION_KEYS: readonly string[] = ['id', 'expectedVersion'];
const BASELINE_KEYS: readonly string[] = ['id', 'contentDigest'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({
        path: `${path}.${key}`,
        code: 'UNKNOWN_PROPERTY',
        message: `unexpected property '${key}'`,
      });
    }
  }
}

function requirePlainObject(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, code: 'TYPE', message: 'must be an object' });
    return undefined;
  }
  return value;
}

function requireString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  issues: ValidationIssue[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, code: 'TYPE', message: 'must be a string' });
    return undefined;
  }
  if (value.length < minLength || value.length > maxLength) {
    issues.push({
      path,
      code: 'LENGTH',
      message: `length must be between ${minLength} and ${maxLength}`,
    });
    return undefined;
  }
  return value;
}

function requireUuid(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, code: 'TYPE', message: 'must be a string' });
    return undefined;
  }
  if (!UUID_PATTERN.test(value)) {
    issues.push({ path, code: 'FORMAT', message: 'must be a uuid' });
    return undefined;
  }
  return value;
}

function isPositiveBigintString(value: string): boolean {
  if (!POSITIVE_BIGINT_PATTERN.test(value)) {
    return false;
  }
  if (value.length !== BIGINT_MAX_DECIMAL.length) {
    return value.length < BIGINT_MAX_DECIMAL.length;
  }
  // same length, digits only: lexicographic comparison equals numeric comparison
  return value <= BIGINT_MAX_DECIMAL;
}

function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const yearPart = parts[0];
  const monthPart = parts[1];
  const dayPart = parts[2];
  if (yearPart === undefined || monthPart === undefined || dayPart === undefined) {
    return false;
  }
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/* ------------------------------------------------------------------ *
 * Request validation
 * ------------------------------------------------------------------ */

export type ValidationResult =
  | { ok: true; value: CreateDraftRequest }
  | { ok: false; issues: ValidationIssue[] };

function validateDefinition(
  raw: unknown,
  issues: ValidationIssue[],
): RuleDefinitionRef | undefined {
  const obj = requirePlainObject(raw, '$.payload.definition', issues);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(obj, DEFINITION_KEYS, '$.payload.definition', issues);
  const id = requireUuid(obj['id'], '$.payload.definition.id', issues);
  const rawVersion = obj['expectedVersion'];
  let expectedVersion: string | undefined;
  if (typeof rawVersion !== 'string') {
    issues.push({
      path: '$.payload.definition.expectedVersion',
      code: 'TYPE',
      message: 'must be a decimal string',
    });
  } else if (!isPositiveBigintString(rawVersion)) {
    issues.push({
      path: '$.payload.definition.expectedVersion',
      code: 'FORMAT',
      message: 'must be a positive BIGINT decimal string without leading zeros',
    });
  } else {
    expectedVersion = rawVersion;
  }
  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function validateBaseline(
  raw: unknown,
  issues: ValidationIssue[],
): BaselineRevisionRef | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const obj = requirePlainObject(raw, '$.payload.baselineRevision', issues);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(obj, BASELINE_KEYS, '$.payload.baselineRevision', issues);
  const id = requireUuid(obj['id'], '$.payload.baselineRevision.id', issues);
  const rawDigest = obj['contentDigest'];
  let contentDigest: string | undefined;
  if (typeof rawDigest !== 'string') {
    issues.push({
      path: '$.payload.baselineRevision.contentDigest',
      code: 'TYPE',
      message: 'must be a string',
    });
  } else if (!SHA256_HEX_PATTERN.test(rawDigest)) {
    issues.push({
      path: '$.payload.baselineRevision.contentDigest',
      code: 'FORMAT',
      message: 'must be 64 lowercase hex characters',
    });
  } else {
    contentDigest = rawDigest;
  }
  if (id === undefined || contentDigest === undefined) {
    return undefined;
  }
  return { id, contentDigest };
}

function validateEvidenceIds(raw: unknown, issues: ValidationIssue[]): string[] | undefined {
  if (!Array.isArray(raw)) {
    issues.push({
      path: '$.payload.sourceEvidenceRevisionIds',
      code: 'TYPE',
      message: 'must be an array',
    });
    return undefined;
  }
  const lengthOk = raw.length >= 1 && raw.length <= 500;
  if (!lengthOk) {
    issues.push({
      path: '$.payload.sourceEvidenceRevisionIds',
      code: 'LENGTH',
      message: 'must contain between 1 and 500 items',
    });
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const id = requireUuid(raw[index], `$.payload.sourceEvidenceRevisionIds[${index}]`, issues);
    if (id === undefined) {
      continue;
    }
    if (seen.has(id)) {
      issues.push({
        path: `$.payload.sourceEvidenceRevisionIds[${index}]`,
        code: 'UNIQUE',
        message: 'duplicate evidence revision id',
      });
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  if (!lengthOk || ids.length !== raw.length) {
    return undefined;
  }
  return ids;
}

function validatePayload(
  raw: unknown,
  issues: ValidationIssue[],
): CreateDraftPayload | undefined {
  const obj = requirePlainObject(raw, '$.payload', issues);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(obj, PAYLOAD_KEYS, '$.payload', issues);
  if (obj['parameterFamily'] !== PARAMETER_FAMILY) {
    issues.push({
      path: '$.payload.parameterFamily',
      code: 'CONST',
      message: `must equal '${PARAMETER_FAMILY}'`,
    });
  }
  const definition = validateDefinition(obj['definition'], issues);
  const profileAdoptionId = requireUuid(
    obj['profileAdoptionId'],
    '$.payload.profileAdoptionId',
    issues,
  );
  const engineManifestRevisionId = requireUuid(
    obj['engineManifestRevisionId'],
    '$.payload.engineManifestRevisionId',
    issues,
  );
  const parameters = requirePlainObject(obj['parameters'], '$.payload.parameters', issues);
  const scope = requirePlainObject(obj['scope'], '$.payload.scope', issues);
  const baselineRevision = validateBaseline(obj['baselineRevision'], issues);
  const sourceEvidenceRevisionIds = validateEvidenceIds(
    obj['sourceEvidenceRevisionIds'],
    issues,
  );

  if (
    definition === undefined ||
    profileAdoptionId === undefined ||
    engineManifestRevisionId === undefined ||
    parameters === undefined ||
    scope === undefined ||
    sourceEvidenceRevisionIds === undefined
  ) {
    return undefined;
  }

  const payload: CreateDraftPayload = {
    parameterFamily: PARAMETER_FAMILY,
    definition,
    profileAdoptionId,
    engineManifestRevisionId,
    parameters,
    scope,
    sourceEvidenceRevisionIds,
  };
  if (baselineRevision !== undefined) {
    payload.baselineRevision = baselineRevision;
  }
  return payload;
}

export function validateCreateDraftRequest(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  const obj = requirePlainObject(input, '$', issues);
  if (obj === undefined) {
    return { ok: false, issues };
  }
  rejectUnknownKeys(obj, TOP_LEVEL_KEYS, '$', issues);

  if (obj['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push({
      path: '$.schemaVersion',
      code: 'CONST',
      message: `must equal '${SCHEMA_VERSION}'`,
    });
  }

  const idempotencyKey = requireString(obj['idempotencyKey'], '$.idempotencyKey', 1, 128, issues);
  const businessDate = requireString(obj['businessDate'], '$.businessDate', 10, 10, issues);
  if (businessDate !== undefined && !isCalendarDate(businessDate)) {
    issues.push({
      path: '$.businessDate',
      code: 'FORMAT',
      message: 'must be an ISO calendar date (YYYY-MM-DD)',
    });
  }
  const reason = requireString(obj['reason'], '$.reason', 1, 2000, issues);
  const payload = validatePayload(obj['payload'], issues);

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  if (
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    payload === undefined
  ) {
    return {
      ok: false,
      issues: [{ path: '$', code: 'INCOMPLETE', message: 'request is incomplete' }],
    };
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

/* ------------------------------------------------------------------ *
 * Business helpers
 * ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => stableStringify(item));
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

function fingerprintOf(request: CreateDraftRequest): string {
  return stableStringify(request);
}

/** Decimal string + 1 without BigInt; undefined when the BIGINT upper bound is reached. */
function incrementBigintString(value: string): string | undefined {
  if (value === BIGINT_MAX_DECIMAL) {
    return undefined;
  }
  const digits = value.split('');
  let index = digits.length - 1;
  while (index >= 0) {
    const current = digits[index];
    if (current === undefined) {
      break;
    }
    if (current === '9') {
      digits[index] = '0';
      index -= 1;
      continue;
    }
    digits[index] = String(Number(current) + 1);
    break;
  }
  const incremented = digits.join('');
  return index < 0 ? `1${incremented}` : incremented;
}

function formatDateTime(date: Date): string {
  const iso = date.toISOString();
  return iso.replace(/\.(\d{3})Z$/, (_match: string, fraction: string) => `.${fraction}000Z`);
}

function withReplayed(response: CreateDraftResponse): CreateDraftResponse {
  return {
    status: response.status,
    receipt: {
      ...response.receipt,
      replayed: true,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({
        objectType: object.objectType,
        objectId: object.objectId,
        revisionRef: {
          kind: object.revisionRef.kind,
          committedVersion: object.revisionRef.committedVersion,
        },
      })),
    },
    result: {
      ruleRevisionId: response.result.ruleRevisionId,
      ruleVersion: response.result.ruleVersion,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Handler
 * ------------------------------------------------------------------ */

export interface HandlerDependencies {
  store?: CommandStore;
  now?: () => Date;
  newId?: () => string;
}

export type CreateDraftHandler = (input: unknown) => HandlerResult<CreateDraftResponse>;

export function createExposureRiskCreateDraftHandler(
  deps: HandlerDependencies = {},
): CreateDraftHandler {
  const store = deps.store ?? createInMemoryCommandStore();
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return function handleCreateDraft(input: unknown): HandlerResult<CreateDraftResponse> {
    // 1. input validation
    const validation = validateCreateDraftRequest(input);
    if (!validation.ok) {
      return {
        ok: false,
        status: 400,
        body: {
          code: ERROR_CODES.VALIDATION_FAILED,
          message: 'request failed schema validation',
          issues: validation.issues,
        },
      };
    }
    const request = validation.value;
    const fingerprint = fingerprintOf(request);

    // 2. idempotency: replay or conflict
    const existing = store.get(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          status: 409,
          body: {
            code: ERROR_CODES.IDEMPOTENCY_CONFLICT,
            message: 'idempotencyKey was already used with a different request payload',
          },
        };
      }
      return { ok: true, status: 200, body: withReplayed(existing.response) };
    }

    // 3. business: CAS commit of the authored rule revision
    const committedVersion = incrementBigintString(request.payload.definition.expectedVersion);
    if (committedVersion === undefined) {
      return {
        ok: false,
        status: 422,
        body: {
          code: ERROR_CODES.VERSION_OVERFLOW,
          message: 'expectedVersion is already at the BIGINT upper bound',
        },
      };
    }

    const ruleRevisionId = newId();
    const controlObjectId = newId();
    const receiptId = newId();

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        completedAt: formatDateTime(now()),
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
            objectId: controlObjectId,
            revisionRef: { kind: 'cas', committedVersion },
          },
        ],
      },
      result: { ruleRevisionId, ruleVersion: committedVersion },
    };

    // 4. persist idempotency record (putIfAbsent protects against concurrent writers)
    const stored = store.putIfAbsent(request.idempotencyKey, { fingerprint, response });
    if (stored.fingerprint !== fingerprint) {
      return {
        ok: false,
        status: 409,
        body: {
          code: ERROR_CODES.IDEMPOTENCY_CONFLICT,
          message: 'idempotencyKey was already used with a different request payload',
        },
      };
    }
    if (stored.response !== response) {
      return { ok: true, status: 200, body: withReplayed(stored.response) };
    }
    return { ok: true, status: 201, body: response };
  };
}
