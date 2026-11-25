import { createHash, randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u21-authority-lifecycle.design.1' as const;

export type AccessEmergencyApproveErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type JsonObject = Record<string, unknown>;

/**
 * Transport-agnostic error raised by the access.emergency.approve operation.
 * `code` maps 1:1 to the machine readable error codes of the M-access domain,
 * `httpStatus` lets a thin HTTP adapter translate it without extra branching.
 */
export class AccessEmergencyApproveError extends Error {
  readonly code: AccessEmergencyApproveErrorCode;
  readonly httpStatus: number;
  readonly details: readonly ValidationIssue[];

  constructor(
    code: AccessEmergencyApproveErrorCode,
    httpStatus: number,
    message: string,
    details: readonly ValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'AccessEmergencyApproveError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    Object.setPrototypeOf(this, AccessEmergencyApproveError.prototype);
  }
}

export interface AccessEmergencyApproveRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: JsonObject;
  readonly request: JsonObject;
  readonly requestControl: JsonObject;
  readonly roleRevisionId: string;
  readonly scope: JsonObject;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly maximumUses: string;
  readonly postReviewDueAt: string;
  readonly authority: JsonObject;
  readonly sourceEvaluation: JsonObject;
}

export type CreatedEntityKind = 'emergency_grant' | 'scope_revision';

export interface CreatedEntity {
  readonly kind: CreatedEntityKind;
  readonly id: string;
}

export interface AccessEmergencyApproveResult {
  readonly created: readonly CreatedEntity[];
  readonly changedControls: readonly JsonObject[];
  readonly eventIds: readonly string[];
  readonly invalidationTaskIds: readonly string[];
  readonly decisionUsed: JsonObject;
  readonly businessFactsReversed: false;
  readonly externalEffectsExecuted: false;
}

export interface AccessEmergencyApproveResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly completedAt: string;
  readonly result: AccessEmergencyApproveResult;
}

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: AccessEmergencyApproveResponse;
}

export interface AccessEmergencyApproveRepository {
  find(idempotencyKey: string): IdempotencyRecord | undefined;
  save(record: IdempotencyRecord): void;
}

/**
 * In-memory repo. Keeps the first receipt for an idempotency key so a replay
 * never mutates state nor produces new event/task identifiers.
 */
export class InMemoryAccessEmergencyApproveRepository
  implements AccessEmergencyApproveRepository
{
  private readonly records = new Map<string, IdempotencyRecord>();

  find(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.records.get(idempotencyKey);
  }

  save(record: IdempotencyRecord): void {
    if (!this.records.has(record.idempotencyKey)) {
      this.records.set(record.idempotencyKey, record);
    }
  }

  clear(): void {
    this.records.clear();
  }

  get size(): number {
    return this.records.size;
  }
}

export interface AccessEmergencyApproveDeps {
  readonly repository?: AccessEmergencyApproveRepository;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const REQUEST_KEY_SET: ReadonlySet<string> = new Set<string>([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'request',
  'requestControl',
  'roleRevisionId',
  'scope',
  'validFrom',
  'validUntil',
  'maximumUses',
  'postReviewDueAt',
  'authority',
  'sourceEvaluation',
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAXIMUM_USES_PATTERN = /^[1-9][0-9]{0,18}$/;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface StringRule {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
  readonly patternMessage?: string;
}

function readString(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  rule: StringRule = {},
): string | undefined {
  if (value === undefined || value === null) {
    issues.push({ path, message: 'is required and must be a string' });
    return undefined;
  }
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (rule.minLength !== undefined && value.length < rule.minLength) {
    issues.push({ path, message: `must contain at least ${rule.minLength} character(s)` });
    return undefined;
  }
  if (rule.maxLength !== undefined && value.length > rule.maxLength) {
    issues.push({ path, message: `must contain at most ${rule.maxLength} character(s)` });
    return undefined;
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    issues.push({ path, message: rule.patternMessage ?? 'has an invalid format' });
    return undefined;
  }
  return value;
}

function readObject(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): JsonObject | undefined {
  if (value === undefined || value === null) {
    issues.push({ path, message: 'is required and must be a JSON object' });
    return undefined;
  }
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'must be a JSON object' });
    return undefined;
  }
  return value;
}

function readDateTime(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): string | undefined {
  const raw = readString(value, path, issues, { minLength: 20, maxLength: 40 });
  if (raw === undefined) {
    return undefined;
  }
  if (!DATE_TIME_PATTERN.test(raw) || !Number.isFinite(Date.parse(raw))) {
    issues.push({
      path,
      message: 'must be an RFC 3339 date-time with an explicit UTC offset',
    });
    return undefined;
  }
  return raw;
}

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (!Number.isInteger(year) || month < 1 || month > 12) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

/**
 * Validates an untrusted payload against the frozen
 * access.emergency.approve.request contract and returns a typed value.
 */
export function parseAccessEmergencyApproveRequest(
  input: unknown,
): AccessEmergencyApproveRequest {
  if (!isPlainObject(input)) {
    throw new AccessEmergencyApproveError(
      'INVALID_ARGUMENT',
      400,
      'access.emergency.approve request body must be a JSON object',
      [{ path: '$', message: 'must be a JSON object' }],
    );
  }

  const body = input;
  const issues: ValidationIssue[] = [];

  for (const key of Object.keys(body)) {
    if (!REQUEST_KEY_SET.has(key)) {
      issues.push({ path: `$.${key}`, message: 'is not an allowed property' });
    }
  }

  const schemaVersion = readString(body['schemaVersion'], '$.schemaVersion', issues, {
    maxLength: 64,
  });
  if (schemaVersion !== undefined && schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readString(body['idempotencyKey'], '$.idempotencyKey', issues, {
    minLength: 1,
    maxLength: 128,
  });

  const businessDate = readString(body['businessDate'], '$.businessDate', issues, {
    minLength: 10,
    maxLength: 10,
  });
  if (businessDate !== undefined && !isCalendarDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: 'must be a valid calendar date (YYYY-MM-DD)' });
  }

  const reason = readString(body['reason'], '$.reason', issues, {
    minLength: 1,
    maxLength: 2000,
  });

  const sourceContext = readObject(body['sourceContext'], '$.sourceContext', issues);
  const observedRequest = readObject(body['request'], '$.request', issues);
  const requestControl = readObject(body['requestControl'], '$.requestControl', issues);

  const roleRevisionId = readString(body['roleRevisionId'], '$.roleRevisionId', issues, {
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
    patternMessage: 'must be a UUID',
  });

  const scope = readObject(body['scope'], '$.scope', issues);
  const validFrom = readDateTime(body['validFrom'], '$.validFrom', issues);
  const validUntil = readDateTime(body['validUntil'], '$.validUntil', issues);

  const maximumUses = readString(body['maximumUses'], '$.maximumUses', issues, {
    minLength: 1,
    maxLength: 19,
    pattern: MAXIMUM_USES_PATTERN,
    patternMessage: 'must be a positive integer encoded as a decimal string',
  });

  const postReviewDueAt = readDateTime(body['postReviewDueAt'], '$.postReviewDueAt', issues);
  const authority = readObject(body['authority'], '$.authority', issues);
  const sourceEvaluation = readObject(body['sourceEvaluation'], '$.sourceEvaluation', issues);

  if (
    validFrom !== undefined &&
    validUntil !== undefined &&
    Date.parse(validUntil) <= Date.parse(validFrom)
  ) {
    issues.push({ path: '$.validUntil', message: 'must be later than validFrom' });
  }
  if (
    validUntil !== undefined &&
    postReviewDueAt !== undefined &&
    Date.parse(postReviewDueAt) < Date.parse(validUntil)
  ) {
    issues.push({
      path: '$.postReviewDueAt',
      message: 'must not be earlier than validUntil',
    });
  }

  if (issues.length > 0) {
    throw new AccessEmergencyApproveError(
      'INVALID_ARGUMENT',
      400,
      'access.emergency.approve request failed schema validation',
      issues,
    );
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey as string,
    businessDate: businessDate as string,
    reason: reason as string,
    sourceContext: sourceContext as JsonObject,
    request: observedRequest as JsonObject,
    requestControl: requestControl as JsonObject,
    roleRevisionId: roleRevisionId as string,
    scope: scope as JsonObject,
    validFrom: validFrom as string,
    validUntil: validUntil as string,
    maximumUses: maximumUses as string,
    postReviewDueAt: postReviewDueAt as string,
    authority: authority as JsonObject,
    sourceEvaluation: sourceEvaluation as JsonObject,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(value));
}

function fingerprintRequest(request: AccessEmergencyApproveRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

function cloneResponse(
  response: AccessEmergencyApproveResponse,
): AccessEmergencyApproveResponse {
  return JSON.parse(JSON.stringify(response)) as AccessEmergencyApproveResponse;
}

function toCommittedControls(observedControl: JsonObject): JsonObject[] {
  const candidates = observedControl['controls'];
  if (Array.isArray(candidates)) {
    const items: JsonObject[] = [];
    for (const candidate of candidates) {
      if (isPlainObject(candidate)) {
        items.push({ ...candidate });
      }
    }
    if (items.length > 0) {
      return items;
    }
  }
  return [{ ...observedControl }];
}

interface ResponseContext {
  readonly now: Date;
  readonly newId: () => string;
}

function buildResponse(
  request: AccessEmergencyApproveRequest,
  ctx: ResponseContext,
): AccessEmergencyApproveResponse {
  const receiptId = ctx.newId();
  const grantId = ctx.newId();
  const scopeRevisionId = ctx.newId();
  const eventIds: string[] = [ctx.newId(), ctx.newId()];
  const invalidationTaskIds: string[] = [ctx.newId()];

  return {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    completedAt: ctx.now.toISOString(),
    result: {
      created: [
        { kind: 'emergency_grant', id: grantId },
        { kind: 'scope_revision', id: scopeRevisionId },
      ],
      changedControls: toCommittedControls(request.requestControl),
      eventIds,
      invalidationTaskIds,
      decisionUsed: { ...request.sourceEvaluation },
      businessFactsReversed: false,
      externalEffectsExecuted: false,
    },
  };
}

const defaultRepository = new InMemoryAccessEmergencyApproveRepository();

export function resetAccessEmergencyApproveStore(): void {
  defaultRepository.clear();
}

/**
 * access.emergency.approve — approves an emergency access request by creating
 * the emergency grant plus its scope revision, emitting audit events and an
 * invalidation task. Idempotent per `idempotencyKey`.
 */
export async function handleAccessEmergencyApprove(
  input: unknown,
  deps: AccessEmergencyApproveDeps = {},
): Promise<AccessEmergencyApproveResponse> {
  const request = parseAccessEmergencyApproveRequest(input);
  const repository = deps.repository ?? defaultRepository;
  const fingerprint = fingerprintRequest(request);

  const existing = repository.find(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new AccessEmergencyApproveError(
        'IDEMPOTENCY_CONFLICT',
        409,
        'idempotencyKey was already used with a different payload',
      );
    }
    return cloneResponse(existing.response);
  }

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  try {
    const response = buildResponse(request, { now: now(), newId });
    repository.save({
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      response,
    });
    return cloneResponse(response);
  } catch (error) {
    if (error instanceof AccessEmergencyApproveError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : 'unknown failure';
    throw new AccessEmergencyApproveError(
      'INTERNAL_ERROR',
      500,
      `access.emergency.approve failed: ${message}`,
    );
  }
}

export const handler = handleAccessEmergencyApprove;

export default handleAccessEmergencyApprove;
