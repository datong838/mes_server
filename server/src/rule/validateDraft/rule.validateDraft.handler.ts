/**
 * rule.validateDraft (M-rule / domain: rule)
 *
 * Handler = input validation + orchestration, service = lifecycle business rules,
 * repo = in-memory idempotency / CAS store. Everything is layered inside this
 * file on purpose (single-file command slice) but the three concerns stay
 * explicit: validateRequest() -> executeValidateDraft() -> ValidateDraftStore.
 */

export const COMMAND_CODE = 'rule.validateDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-lifecycle.2' as const;
export const RESULT_KIND = 'native_validateDraft_completed' as const;

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export type ErrorStatus = 400 | 409 | 500;

const MAX_BIGINT = 9223372036854775807n;
const MAX_BIGINT_DECIMAL = '9223372036854775807';

export interface CasRef {
  id: string;
  expectedVersion: string;
}

export interface ValidateDraftPayload {
  ruleRevision: CasRef;
  ruleControl?: CasRef;
  validationPolicyRevision?: CasRef;
  contentDigest: string;
  scopeDigest: string;
  validationSuiteRevisionId: string;
}

export interface ValidateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: ValidateDraftPayload;
}

export type AffectedObjectType =
  | 'business_rule_revision'
  | 'rule_revision_control'
  | 'approval_instance'
  | 'approval_step'
  | 'rule_approval_binding'
  | 'business_rule_binding';

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: { kind: 'cas'; committedVersion: string };
}

export interface ValidateDraftResponseBody {
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof COMMAND_CODE;
    idempotencyKey: string;
    completedAt: string;
    resultKind: typeof RESULT_KIND;
    replayed: boolean;
    affectedObjects: AffectedObject[];
  };
  result: {
    ruleRevision: { id: string; rowVersion: string };
  };
}

export interface ValidateDraftErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

export type HandlerResult =
  | { ok: true; status: 200; body: ValidateDraftResponseBody }
  | { ok: false; status: ErrorStatus; body: ValidateDraftErrorBody };

/* -------------------------------------------------------------------------- */
/* repo: in-memory optimistic-CAS + idempotency store                          */
/* -------------------------------------------------------------------------- */

export interface VersionedRecord {
  id: string;
  rowVersion: string;
}

export interface StoredIdempotentResult {
  fingerprint: string;
  body: ValidateDraftResponseBody;
}

export interface ValidateDraftStore {
  idempotency: Map<string, StoredIdempotentResult>;
  revisions: Map<string, VersionedRecord>;
  controls: Map<string, VersionedRecord>;
}

export function createInMemoryStore(): ValidateDraftStore {
  return {
    idempotency: new Map<string, StoredIdempotentResult>(),
    revisions: new Map<string, VersionedRecord>(),
    controls: new Map<string, VersionedRecord>(),
  };
}

const DEFAULT_STORE: ValidateDraftStore = createInMemoryStore();

/* -------------------------------------------------------------------------- */
/* errors                                                                      */
/* -------------------------------------------------------------------------- */

export class ValidateDraftError extends Error {
  public readonly code: ErrorCode;
  public readonly status: ErrorStatus;
  public readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, status: ErrorStatus, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ValidateDraftError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/* -------------------------------------------------------------------------- */
/* primitive helpers                                                           */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const POSITIVE_DECIMAL_RE = /^[1-9][0-9]{0,18}$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function isSha256Hex(value: string): boolean {
  return DIGEST_RE.test(value);
}

export function isPositiveBigintDecimal(value: string): boolean {
  if (!POSITIVE_DECIMAL_RE.test(value)) return false;
  const parsed = BigInt(value);
  return parsed > 0n && parsed <= MAX_BIGINT;
}

function isIsoCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function incrementDecimalVersion(value: string): string {
  if (!isPositiveBigintDecimal(value)) {
    throw new ValidateDraftError('INVALID_ARGUMENT', 400, 'expectedVersion is not a positive BIGINT decimal string', {
      expectedVersion: value,
    });
  }
  const next = BigInt(value) + 1n;
  if (next > MAX_BIGINT) {
    throw new ValidateDraftError('VERSION_CONFLICT', 409, 'rowVersion would exceed BIGINT range', {
      expectedVersion: value,
      maxVersion: MAX_BIGINT_DECIMAL,
    });
  }
  return next.toString();
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const seconds = iso.slice(0, 19);
  const millis = iso.slice(20, 23);
  return `${seconds}.${millis}000Z`;
}

function defaultNewId(): string {
  const candidate = globalThis as { crypto?: { randomUUID?: () => string } };
  const cryptoApi = candidate.crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      out += '-';
      continue;
    }
    if (i === 14) {
      out += '4';
      continue;
    }
    if (i === 19) {
      out += hex.charAt(8 + Math.floor(Math.random() * 4));
      continue;
    }
    out += hex.charAt(Math.floor(Math.random() * 16));
  }
  return out;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(',')}}`;
}

/* -------------------------------------------------------------------------- */
/* handler layer: input validation                                             */
/* -------------------------------------------------------------------------- */

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationOutcome =
  | { ok: true; value: ValidateDraftRequest }
  | { ok: false; issues: ValidationIssue[] };

const REQUEST_KEYS: readonly string[] = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'ruleRevision',
  'ruleControl',
  'validationPolicyRevision',
  'contentDigest',
  'scopeDigest',
  'validationSuiteRevisionId',
];

function readString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  issues: ValidationIssue[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (value.length < minLength || value.length > maxLength) {
    issues.push({ path, message: `length must be between ${minLength} and ${maxLength}` });
    return undefined;
  }
  return value;
}

function readUuid(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (!isUuid(value)) {
    issues.push({ path, message: 'must be a uuid' });
    return undefined;
  }
  return value;
}

function readDigest(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (!isSha256Hex(value)) {
    issues.push({ path, message: 'must be a lowercase sha256 hex digest (64 chars)' });
    return undefined;
  }
  return value;
}

function readBigintVersion(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a decimal string' });
    return undefined;
  }
  if (!isPositiveBigintDecimal(value)) {
    issues.push({ path, message: 'must be a positive BIGINT decimal string (1..19 digits)' });
    return undefined;
  }
  return value;
}

function readCasRef(value: unknown, path: string, required: boolean, issues: ValidationIssue[]): CasRef | undefined {
  if (value === undefined) {
    if (required) issues.push({ path, message: 'is required' });
    return undefined;
  }
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'id' && key !== 'expectedVersion') {
      issues.push({ path: `${path}.${key}`, message: 'unknown property' });
    }
  }
  const id = readUuid(value['id'], `${path}.id`, issues);
  const expectedVersion = readBigintVersion(value['expectedVersion'], `${path}.expectedVersion`, issues);
  if (id === undefined || expectedVersion === undefined) return undefined;
  return { id, expectedVersion };
}

function readPayload(value: unknown, issues: ValidationIssue[]): ValidateDraftPayload | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: 'payload', message: 'must be an object' });
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!PAYLOAD_KEYS.includes(key)) {
      issues.push({ path: `payload.${key}`, message: 'unknown property' });
    }
  }
  const ruleRevision = readCasRef(value['ruleRevision'], 'payload.ruleRevision', true, issues);
  const ruleControl = readCasRef(value['ruleControl'], 'payload.ruleControl', false, issues);
  const validationPolicyRevision = readCasRef(
    value['validationPolicyRevision'],
    'payload.validationPolicyRevision',
    false,
    issues,
  );
  const contentDigest = readDigest(value['contentDigest'], 'payload.contentDigest', issues);
  const scopeDigest = readDigest(value['scopeDigest'], 'payload.scopeDigest', issues);
  const validationSuiteRevisionId = readUuid(
    value['validationSuiteRevisionId'],
    'payload.validationSuiteRevisionId',
    issues,
  );

  if (
    ruleRevision === undefined ||
    contentDigest === undefined ||
    scopeDigest === undefined ||
    validationSuiteRevisionId === undefined
  ) {
    return undefined;
  }

  const payload: ValidateDraftPayload = {
    ruleRevision,
    contentDigest,
    scopeDigest,
    validationSuiteRevisionId,
  };
  if (ruleControl !== undefined) payload.ruleControl = ruleControl;
  if (validationPolicyRevision !== undefined) payload.validationPolicyRevision = validationPolicyRevision;
  return payload;
}

export function validateRequest(raw: unknown): ValidationOutcome {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'request body must be a JSON object' }] };
  }

  const issues: ValidationIssue[] = [];
  for (const key of Object.keys(raw)) {
    if (!REQUEST_KEYS.includes(key)) {
      issues.push({ path: key, message: 'unknown property' });
    }
  }

  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push({ path: 'schemaVersion', message: `must be "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readString(raw['idempotencyKey'], 'idempotencyKey', 1, 128, issues);
  const reason = readString(raw['reason'], 'reason', 1, 2000, issues);

  const rawBusinessDate = raw['businessDate'];
  let businessDate: string | undefined;
  if (typeof rawBusinessDate !== 'string') {
    issues.push({ path: 'businessDate', message: 'must be a string' });
  } else if (!isIsoCalendarDate(rawBusinessDate)) {
    issues.push({ path: 'businessDate', message: 'must be a valid calendar date (YYYY-MM-DD)' });
  } else {
    businessDate = rawBusinessDate;
  }

  const payload = readPayload(raw['payload'], issues);

  if (
    issues.length > 0 ||
    idempotencyKey === undefined ||
    reason === undefined ||
    businessDate === undefined ||
    payload === undefined
  ) {
    return {
      ok: false,
      issues: issues.length > 0 ? issues : [{ path: '$', message: 'invalid request' }],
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

/* -------------------------------------------------------------------------- */
/* service layer: draft validation / CAS / idempotent replay                    */
/* -------------------------------------------------------------------------- */

function assertCas(records: Map<string, VersionedRecord>, ref: CasRef): void {
  const current = records.get(ref.id);
  if (current !== undefined && current.rowVersion !== ref.expectedVersion) {
    throw new ValidateDraftError('VERSION_CONFLICT', 409, 'optimistic concurrency check failed', {
      objectId: ref.id,
      expectedVersion: ref.expectedVersion,
      actualVersion: current.rowVersion,
    });
  }
}

function commitCas(records: Map<string, VersionedRecord>, ref: CasRef): string {
  const committedVersion = incrementDecimalVersion(ref.expectedVersion);
  records.set(ref.id, { id: ref.id, rowVersion: committedVersion });
  return committedVersion;
}

function fingerprintOf(request: ValidateDraftRequest): string {
  return stableStringify({
    businessDate: request.businessDate,
    reason: request.reason,
    payload: request.payload,
  });
}

export interface ResolvedDeps {
  store: ValidateDraftStore;
  now: () => Date;
  newId: () => string;
}

export async function executeValidateDraft(
  request: ValidateDraftRequest,
  deps: ResolvedDeps,
): Promise<ValidateDraftResponseBody> {
  const fingerprint = fingerprintOf(request);

  const stored = deps.store.idempotency.get(request.idempotencyKey);
  if (stored !== undefined) {
    if (stored.fingerprint !== fingerprint) {
      throw new ValidateDraftError(
        'IDEMPOTENCY_CONFLICT',
        409,
        'idempotencyKey was already used with a different request payload',
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return {
      ...stored.body,
      receipt: { ...stored.body.receipt, replayed: true },
    };
  }

  // optimistic concurrency pre-checks (no mutation before every check passes)
  assertCas(deps.store.revisions, request.payload.ruleRevision);
  if (request.payload.ruleControl !== undefined) {
    assertCas(deps.store.controls, request.payload.ruleControl);
  }

  const affectedObjects: AffectedObject[] = [];
  const ruleRevisionCommitted = commitCas(deps.store.revisions, request.payload.ruleRevision);
  affectedObjects.push({
    objectType: 'business_rule_revision',
    objectId: request.payload.ruleRevision.id,
    revisionRef: { kind: 'cas', committedVersion: ruleRevisionCommitted },
  });

  if (request.payload.ruleControl !== undefined) {
    const controlCommitted = commitCas(deps.store.controls, request.payload.ruleControl);
    affectedObjects.push({
      objectType: 'rule_revision_control',
      objectId: request.payload.ruleControl.id,
      revisionRef: { kind: 'cas', committedVersion: controlCommitted },
    });
  }

  const body: ValidateDraftResponseBody = {
    status: 'completed',
    receipt: {
      receiptId: deps.newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatCompletedAt(deps.now()),
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects,
    },
    result: {
      ruleRevision: {
        id: request.payload.ruleRevision.id,
        rowVersion: ruleRevisionCommitted,
      },
    },
  };

  deps.store.idempotency.set(request.idempotencyKey, { fingerprint, body });
  return body;
}

/* -------------------------------------------------------------------------- */
/* handler entry point                                                         */
/* -------------------------------------------------------------------------- */

export interface RuleValidateDraftDeps {
  store?: ValidateDraftStore;
  now?: () => Date;
  newId?: () => string;
}

function resolveDeps(deps: RuleValidateDraftDeps): ResolvedDeps {
  return {
    store: deps.store ?? DEFAULT_STORE,
    now: deps.now ?? (() => new Date()),
    newId: deps.newId ?? defaultNewId,
  };
}

/**
 * rule.validateDraft command handler.
 * Never throws for expected failures: returns a typed result union carrying the
 * HTTP status and the contract error body.
 */
export async function handleValidateDraft(
  raw: unknown,
  deps: RuleValidateDraftDeps = {},
): Promise<HandlerResult> {
  const parsed = validateRequest(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 400,
      body: {
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'request payload does not match rule.validateDraft.request.schema.json',
          details: { issues: parsed.issues },
        },
      },
    };
  }

  try {
    const body = await executeValidateDraft(parsed.value, resolveDeps(deps));
    return { ok: true, status: 200, body };
  } catch (error) {
    if (error instanceof ValidateDraftError) {
      const payload: ValidateDraftErrorBody = {
        error: {
          code: error.code,
          message: error.message,
        },
      };
      if (error.details !== undefined) payload.error.details = error.details;
      return { ok: false, status: error.status, body: payload };
    }
    return {
      ok: false,
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR', message: 'unexpected error while validating draft' } },
    };
  }
}

export const validateDraft = handleValidateDraft;
