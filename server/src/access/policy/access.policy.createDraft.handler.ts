/**
 * access.policy.createDraft (module M-access, domain access).
 *
 * Layers in this file:
 *  - handler : input validation + orchestration + error mapping
 *  - service : business logic (idempotency, digest, lifecycle of the draft)
 *  - repo    : in-memory idempotency/draft store
 *
 * Contract: urn:mrpmes:auth416:access.policy.createDraft.{request,response}
 */
import { createHash, randomUUID } from 'node:crypto';

export const API_ID = 'access.policy.createDraft' as const;
export const SCHEMA_VERSION = 'u21-authority-lifecycle.design.1' as const;
export const AUTHORITY_EFFECT_NONE = 'none' as const;

export type CreateDraftErrorCode = 'E_VALIDATION' | 'E_IDEMPOTENCY_CONFLICT' | 'E_INTERNAL';

/** Typed error carrying a stable machine readable code and the offending paths. */
export class CreateDraftError extends Error {
  readonly code: CreateDraftErrorCode;
  readonly details: readonly string[];
  readonly httpStatus: number;

  constructor(code: CreateDraftErrorCode, message: string, details: readonly string[] = [], httpStatus = 400) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    this.details = [...details];
    this.httpStatus = httpStatus;
  }
}

export interface DocumentRef {
  readonly documentId?: string;
  readonly documentType?: string;
  readonly version?: string;
  readonly uri?: string;
  readonly revisionId?: string;
  readonly [key: string]: unknown;
}

export interface PolicyBody {
  readonly [key: string]: unknown;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: DocumentRef;
  readonly body: PolicyBody;
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly draftVersion: string;
  readonly contentDigest: string;
  readonly authorityEffect: typeof AUTHORITY_EFFECT_NONE;
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly completedAt: string;
  readonly result: CreateDraftResult;
}

export interface ErrorBody {
  readonly error: {
    readonly code: CreateDraftErrorCode;
    readonly message: string;
    readonly details: readonly string[];
  };
}

export type HandlerOutcome =
  | { readonly status: 200; readonly body: CreateDraftResponse }
  | { readonly status: 400 | 409 | 500; readonly body: ErrorBody };

/* -------------------------------------------------------------------------- */
/* JSON helpers                                                                */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deterministic JSON serialization: object keys are sorted, `undefined` is dropped. */
export function stableStringify(value: unknown): string {
  return serializeStable(value, new Set<object>());
}

function serializeStable(value: unknown, seen: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  const valueType = typeof value;
  if (valueType === 'string') {
    return JSON.stringify(value as string);
  }
  if (valueType === 'number') {
    const numeric = value as number;
    if (!Number.isFinite(numeric)) {
      throw new TypeError('non-finite number is not JSON serializable');
    }
    return JSON.stringify(numeric);
  }
  if (valueType === 'boolean') {
    return value === true ? 'true' : 'false';
  }
  if (valueType === 'bigint' || valueType === 'function' || valueType === 'symbol' || valueType === 'undefined') {
    throw new TypeError(`${valueType} is not JSON serializable`);
  }

  const container = value as object;
  if (seen.has(container)) {
    throw new TypeError('circular reference is not JSON serializable');
  }
  seen.add(container);

  let serialized: string;
  if (Array.isArray(container)) {
    const items = container.map((item: unknown) => serializeStable(item === undefined ? null : item, seen));
    serialized = `[${items.join(',')}]`;
  } else {
    const record = container as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${serializeStable(record[key], seen)}`);
    serialized = `{${entries.join(',')}}`;
  }

  seen.delete(container);
  return serialized;
}

function isJsonSerializable(value: unknown): boolean {
  try {
    stableStringify(value);
    return true;
  } catch {
    return false;
  }
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
  );
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                  */
/* -------------------------------------------------------------------------- */

const REQUEST_PROPERTY_NAMES: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'body',
];

const DOCUMENT_REF_STRING_PROPERTIES: readonly string[] = [
  'documentId',
  'documentType',
  'version',
  'uri',
  'revisionId',
];

/**
 * Validates an untrusted payload against the frozen request schema and returns a
 * normalized request. Throws `CreateDraftError('E_VALIDATION')` with all issues.
 */
export function validateCreateDraftRequest(raw: unknown): CreateDraftRequest {
  if (!isPlainObject(raw)) {
    throw new CreateDraftError('E_VALIDATION', 'request must be a JSON object', ['$: expected a JSON object']);
  }

  const issues: string[] = [];

  for (const propertyName of Object.keys(raw)) {
    if (!REQUEST_PROPERTY_NAMES.includes(propertyName)) {
      issues.push(`$: unexpected property "${propertyName}"`);
    }
  }

  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push(`$.schemaVersion: expected "${SCHEMA_VERSION}"`);
  }

  let idempotencyKey = '';
  const rawIdempotencyKey = raw['idempotencyKey'];
  if (typeof rawIdempotencyKey !== 'string') {
    issues.push('$.idempotencyKey: expected a string');
  } else if (rawIdempotencyKey.length < 1 || rawIdempotencyKey.length > 128) {
    issues.push('$.idempotencyKey: length must be between 1 and 128 characters');
  } else {
    idempotencyKey = rawIdempotencyKey;
  }

  let businessDate = '';
  const rawBusinessDate = raw['businessDate'];
  if (typeof rawBusinessDate !== 'string') {
    issues.push('$.businessDate: expected a string in YYYY-MM-DD form');
  } else if (!isCalendarDate(rawBusinessDate)) {
    issues.push('$.businessDate: expected a valid calendar date in YYYY-MM-DD form');
  } else {
    businessDate = rawBusinessDate;
  }

  let reason = '';
  const rawReason = raw['reason'];
  if (typeof rawReason !== 'string') {
    issues.push('$.reason: expected a string');
  } else if (rawReason.length < 1 || rawReason.length > 2000) {
    issues.push('$.reason: length must be between 1 and 2000 characters');
  } else {
    reason = rawReason;
  }

  let sourceContext: DocumentRef = {};
  const rawSourceContext = raw['sourceContext'];
  if (!isPlainObject(rawSourceContext)) {
    issues.push('$.sourceContext: expected a document reference object');
  } else {
    for (const propertyName of DOCUMENT_REF_STRING_PROPERTIES) {
      const propertyValue = rawSourceContext[propertyName];
      if (propertyValue === undefined) {
        continue;
      }
      if (typeof propertyValue !== 'string' || propertyValue.length === 0) {
        issues.push(`$.sourceContext.${propertyName}: expected a non-empty string`);
      }
    }
    if (!isJsonSerializable(rawSourceContext)) {
      issues.push('$.sourceContext: contains values that are not JSON serializable');
    } else {
      sourceContext = rawSourceContext;
    }
  }

  let body: PolicyBody = {};
  const rawBody = raw['body'];
  if (!isPlainObject(rawBody)) {
    issues.push('$.body: expected a policy body object');
  } else if (!isJsonSerializable(rawBody)) {
    issues.push('$.body: contains values that are not JSON serializable');
  } else {
    body = rawBody;
  }

  if (issues.length > 0) {
    throw new CreateDraftError('E_VALIDATION', 'request failed createDraft schema validation', issues);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    sourceContext,
    body,
  };
}

/* -------------------------------------------------------------------------- */
/* Repo                                                                        */
/* -------------------------------------------------------------------------- */

export interface StoredDraft {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly draftVersion: string;
  readonly contentDigest: string;
}

export interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface CreateDraftRepository {
  findIdempotencyRecord(idempotencyKey: string): IdempotencyRecord | undefined;
  saveIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): void;
  insertDraft(draft: StoredDraft): void;
  findDraft(draftId: string): StoredDraft | undefined;
}

export class InMemoryCreateDraftRepository implements CreateDraftRepository {
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();
  private readonly drafts = new Map<string, StoredDraft>();

  findIdempotencyRecord(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.idempotencyRecords.get(idempotencyKey);
  }

  saveIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): void {
    this.idempotencyRecords.set(idempotencyKey, record);
  }

  insertDraft(draft: StoredDraft): void {
    this.drafts.set(draft.draftId, draft);
  }

  findDraft(draftId: string): StoredDraft | undefined {
    return this.drafts.get(draftId);
  }
}

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  nextUuid(): string;
}

/** Fingerprint of the semantically meaningful request payload (idempotency scope). */
export function fingerprintOf(request: CreateDraftRequest): string {
  return sha256Hex(
    stableStringify({
      schemaVersion: request.schemaVersion,
      businessDate: request.businessDate,
      reason: request.reason,
      sourceContext: request.sourceContext,
      body: request.body,
    }),
  );
}

export class AccessPolicyCreateDraftService {
  private readonly repo: CreateDraftRepository;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;

  constructor(
    repo: CreateDraftRepository = new InMemoryCreateDraftRepository(),
    clock: Clock = { now: () => new Date() },
    ids: IdGenerator = { nextUuid: () => randomUUID() },
  ) {
    this.repo = repo;
    this.clock = clock;
    this.ids = ids;
  }

  createDraft(rawInput: unknown): CreateDraftResponse {
    const request = validateCreateDraftRequest(rawInput);
    const fingerprint = fingerprintOf(request);

    const existing = this.repo.findIdempotencyRecord(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new CreateDraftError(
          'E_IDEMPOTENCY_CONFLICT',
          `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
          ['$.idempotencyKey: reused with a different payload'],
          409,
        );
      }
      return existing.response;
    }

    const contentDigest = sha256Hex(stableStringify(request.body));
    const draft: StoredDraft = {
      draftId: this.ids.nextUuid(),
      draftRevisionId: this.ids.nextUuid(),
      draftVersion: '1',
      contentDigest,
    };

    // Read-check-write below is fully synchronous: there is no `await` between the
    // idempotency lookup and the persist call, so a key cannot be claimed twice.
    this.repo.insertDraft(draft);

    const response: CreateDraftResponse = {
      schemaVersion: SCHEMA_VERSION,
      receiptId: this.ids.nextUuid(),
      completedAt: this.clock.now().toISOString(),
      result: {
        draftId: draft.draftId,
        draftRevisionId: draft.draftRevisionId,
        draftVersion: draft.draftVersion,
        contentDigest: draft.contentDigest,
        authorityEffect: AUTHORITY_EFFECT_NONE,
      },
    };

    this.repo.saveIdempotencyRecord(request.idempotencyKey, { fingerprint, response });
    return response;
  }
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                     */
/* -------------------------------------------------------------------------- */

export const defaultCreateDraftService = new AccessPolicyCreateDraftService();

/** Entry point: validates input, delegates to the service and maps errors to codes. */
export function handleAccessPolicyCreateDraft(
  rawInput: unknown,
  service: AccessPolicyCreateDraftService = defaultCreateDraftService,
): HandlerOutcome {
  try {
    const body = service.createDraft(rawInput);
    return { status: 200, body };
  } catch (error: unknown) {
    if (error instanceof CreateDraftError) {
      const status = error.httpStatus === 409 ? 409 : 400;
      return {
        status,
        body: { error: { code: error.code, message: error.message, details: error.details } },
      };
    }
    const message = error instanceof Error ? error.message : 'unexpected internal error';
    return { status: 500, body: { error: { code: 'E_INTERNAL', message, details: [] } } };
  }
}

export const createDraftHandler = {
  apiId: API_ID,
  handle: handleAccessPolicyCreateDraft,
} as const;
