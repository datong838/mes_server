/**
 * production.order.createDraft
 *
 * Creates a production order draft bound to an immutable upstream source snapshot.
 * Frozen contracts:
 *   cloud/contracts/schemas/production.order.createDraft.request.schema.json
 *   cloud/contracts/schemas/production.order.createDraft.response.schema.json
 *
 * Layering (single file per module convention, but explicitly separated):
 *   - handler: input validation, orchestration, error codes
 *   - service: draft creation business rules
 *   - repo:    in-memory idempotency receipt store + draft store
 */

export const COMMAND_CODE = 'production.order.createDraft' as const;
export const SOURCE_CONTENT_CONTRACT_CODE = 'production.plan.sources.1' as const;
export const SCHEMA_VERSION = 'u21-production-source-origin.1' as const;
export const DRAFT_OBJECT_TYPE = 'production.order.draft' as const;

export interface ValidationIssue {
  path: string;
  message: string;
}

export type CommandErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface CommandError {
  code: CommandErrorCode;
  message: string;
  details?: ValidationIssue[];
}

export interface ObjectRefInput {
  id: string;
  expectedVersion: string;
}

export interface CreateDraftPayload {
  site: ObjectRefInput;
  item: ObjectRefInput;
  specRevision: ObjectRefInput;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string;
  dependencySnapshotId: string;
  payload: CreateDraftPayload;
}

export interface RevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  revisionRef: RevisionRef;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface DraftResult {
  draftId: string;
  draftVersion: string;
  state: 'draft';
  sourceContentContractCode: typeof SOURCE_CONTENT_CONTRACT_CODE;
  draftRevisionId: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: DraftResult;
}

export type CreateDraftOutcome =
  | { ok: true; status: number; response: CreateDraftResponse }
  | { ok: false; status: number; error: CommandError };

/* ------------------------------------------------------------------ */
/* validation primitives                                              */
/* ------------------------------------------------------------------ */

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);

const PAYLOAD_KEYS: ReadonlySet<string> = new Set(['site', 'item', 'specRevision']);

const REF_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

const MAX_BIGINT_DECIMAL = '9223372036854775807';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_DECIMAL_PATTERN = /^[1-9][0-9]*$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** Positive BIGINT decimal string (no leading zeros, <= 9223372036854775807). */
function isPositiveBigintString(value: string): boolean {
  if (!POSITIVE_DECIMAL_PATTERN.test(value)) return false;
  if (value.length > MAX_BIGINT_DECIMAL.length) return false;
  if (value.length === MAX_BIGINT_DECIMAL.length && value > MAX_BIGINT_DECIMAL) return false;
  return true;
}

function isIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1) return false;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return (
    candidate.getUTCFullYear() === year &&
    candidate.getUTCMonth() === month - 1 &&
    candidate.getUTCDate() === day
  );
}

function generateUuid(): string {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      out += '-';
      continue;
    }
    const random = Math.floor(Math.random() * 16);
    if (i === 14) {
      out += '4';
      continue;
    }
    if (i === 19) {
      out += hex[(random & 0x3) | 0x8];
      continue;
    }
    out += hex[random];
  }
  return out;
}

function readString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  issues: ValidationIssue[],
): string | null {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return null;
  }
  if (value.length < minLength || value.length > maxLength) {
    issues.push({ path, message: `length must be between ${minLength} and ${maxLength}` });
    return null;
  }
  return value;
}

function readUuid(value: unknown, path: string, issues: ValidationIssue[]): string | null {
  const candidate = readString(value, path, 1, 64, issues);
  if (candidate === null) return null;
  if (!isUuid(candidate)) {
    issues.push({ path, message: 'must be a uuid' });
    return null;
  }
  return candidate;
}

function validateObjectRef(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): ObjectRefInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    issues.push({ path, message: 'must be an object with id and expectedVersion' });
    return null;
  }
  const ref = value as Record<string, unknown>;
  for (const key of Object.keys(ref)) {
    if (!REF_KEYS.has(key)) {
      issues.push({ path: `${path}.${key}`, message: 'unknown property' });
    }
  }
  let valid = true;
  const id = ref['id'];
  if (typeof id !== 'string' || !isUuid(id)) {
    issues.push({ path: `${path}.id`, message: 'must be a uuid string' });
    valid = false;
  }
  const expectedVersion = ref['expectedVersion'];
  if (typeof expectedVersion !== 'string' || !isPositiveBigintString(expectedVersion)) {
    issues.push({
      path: `${path}.expectedVersion`,
      message: 'must be a positive BIGINT decimal string without leading zeros (<= 9223372036854775807)',
    });
    valid = false;
  }
  if (!valid) return null;
  return { id: id as string, expectedVersion: expectedVersion as string };
}

function validatePayload(
  value: unknown,
  issues: ValidationIssue[],
): CreateDraftPayload | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    issues.push({ path: '$.payload', message: 'must be an object' });
    return null;
  }
  const payload = value as Record<string, unknown>;
  for (const key of Object.keys(payload)) {
    if (!PAYLOAD_KEYS.has(key)) {
      issues.push({ path: `$.payload.${key}`, message: 'unknown property' });
    }
  }
  const site = validateObjectRef(payload['site'], '$.payload.site', issues);
  const item = validateObjectRef(payload['item'], '$.payload.item', issues);
  const specRevision = validateObjectRef(payload['specRevision'], '$.payload.specRevision', issues);
  if (site === null || item === null || specRevision === null) return null;
  return { site, item, specRevision };
}

type ParsedRequest =
  | { ok: true; value: CreateDraftRequest }
  | { ok: false; error: CommandError };

function invalidRequest(issues: ValidationIssue[]): ParsedRequest {
  return {
    ok: false,
    error: {
      code: 'INVALID_REQUEST',
      message: 'request failed schema validation',
      details: issues,
    },
  };
}

function validateCreateDraftRequest(raw: unknown): ParsedRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalidRequest([{ path: '$', message: 'request body must be a JSON object' }]);
  }
  const body = raw as Record<string, unknown>;
  const issues: ValidationIssue[] = [];

  for (const key of Object.keys(body)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      issues.push({ path: `$.${key}`, message: 'unknown property' });
    }
  }

  if (body['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must be the constant "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readString(body['idempotencyKey'], '$.idempotencyKey', 1, 128, issues);

  let businessDate: string | null = null;
  const rawBusinessDate = readString(body['businessDate'], '$.businessDate', 10, 10, issues);
  if (rawBusinessDate !== null) {
    if (!isIsoDate(rawBusinessDate)) {
      issues.push({ path: '$.businessDate', message: 'must be a valid ISO date (YYYY-MM-DD)' });
    } else {
      businessDate = rawBusinessDate;
    }
  }

  const reason = readString(body['reason'], '$.reason', 1, 2000, issues);
  const approvalRef = readUuid(body['approvalRef'], '$.approvalRef', issues);
  const dependencySnapshotId = readUuid(
    body['dependencySnapshotId'],
    '$.dependencySnapshotId',
    issues,
  );
  const payload = validatePayload(body['payload'], issues);

  if (
    issues.length > 0 ||
    idempotencyKey === null ||
    businessDate === null ||
    reason === null ||
    approvalRef === null ||
    dependencySnapshotId === null ||
    payload === null
  ) {
    if (issues.length === 0) {
      issues.push({ path: '$', message: 'malformed request' });
    }
    return invalidRequest(issues);
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      approvalRef,
      dependencySnapshotId,
      payload,
    },
  };
}

/* ------------------------------------------------------------------ */
/* repo layer (in-memory)                                             */
/* ------------------------------------------------------------------ */

interface DraftRecord {
  draftId: string;
  draftVersion: string;
  draftRevisionId: string;
  state: 'draft';
  businessDate: string;
  idempotencyKey: string;
  approvalRef: string;
  dependencySnapshotId: string;
  reason: string;
  createdAt: string;
}

interface IdempotencyEntry {
  fingerprint: string;
  response: CreateDraftResponse;
}

const draftStore = new Map<string, DraftRecord>();
const idempotencyStore = new Map<string, IdempotencyEntry>();

function findDraftById(draftId: string): DraftRecord | undefined {
  return draftStore.get(draftId);
}

function findReceiptByIdempotencyKey(idempotencyKey: string): IdempotencyEntry | undefined {
  return idempotencyStore.get(idempotencyKey);
}

function saveDraft(record: DraftRecord): void {
  draftStore.set(record.draftId, record);
}

function saveReceipt(idempotencyKey: string, entry: IdempotencyEntry): void {
  idempotencyStore.set(idempotencyKey, entry);
}

/** Test / process lifecycle helper: clears the in-memory stores. */
export function resetCreateDraftStore(): void {
  draftStore.clear();
  idempotencyStore.clear();
}

/** Read-only projection used by callers that need to inspect a created draft. */
export function getDraftById(draftId: string): DraftRecord | undefined {
  const record = findDraftById(draftId);
  if (record === undefined) return undefined;
  return { ...record };
}

/* ------------------------------------------------------------------ */
/* service layer                                                      */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map(
    (key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`,
  );
  return `{${entries.join(',')}}`;
}

function fingerprintOf(request: CreateDraftRequest): string {
  return stableStringify(request);
}

function createDraft(request: CreateDraftRequest): CreateDraftResponse {
  const completedAt = new Date().toISOString();
  const draftId = generateUuid();
  const draftRevisionId = generateUuid();
  const draftVersion = '1';

  const record: DraftRecord = {
    draftId,
    draftVersion,
    draftRevisionId,
    state: 'draft',
    businessDate: request.businessDate,
    idempotencyKey: request.idempotencyKey,
    approvalRef: request.approvalRef,
    dependencySnapshotId: request.dependencySnapshotId,
    reason: request.reason,
    createdAt: completedAt,
  };
  saveDraft(record);

  return {
    status: 'completed',
    receipt: {
      receiptId: generateUuid(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'draft',
      completedAt,
      replayed: false,
      affectedObjects: [
        {
          objectType: DRAFT_OBJECT_TYPE,
          objectId: draftId,
          revisionRef: { kind: 'cas', committedVersion: draftVersion },
        },
      ],
    },
    result: {
      draftId,
      draftVersion,
      state: 'draft',
      sourceContentContractCode: SOURCE_CONTENT_CONTRACT_CODE,
      draftRevisionId,
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler layer                                                      */
/* ------------------------------------------------------------------ */

export function handleCreateDraft(raw: unknown): CreateDraftOutcome {
  const parsed = validateCreateDraftRequest(raw);
  if (!parsed.ok) {
    return { ok: false, status: 400, error: parsed.error };
  }
  const request = parsed.value;
  const fingerprint = fingerprintOf(request);

  const existing = findReceiptByIdempotencyKey(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      return {
        ok: false,
        status: 409,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: `idempotencyKey '${request.idempotencyKey}' was already used with a different request body`,
        },
      };
    }
    const replayedResponse: CreateDraftResponse = {
      status: 'completed',
      receipt: { ...existing.response.receipt, replayed: true },
      result: { ...existing.response.result },
    };
    return { ok: true, status: 200, response: replayedResponse };
  }

  try {
    const response = createDraft(request);
    saveReceipt(request.idempotencyKey, { fingerprint, response });
    return { ok: true, status: 201, response };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unexpected error while creating draft';
    return {
      ok: false,
      status: 500,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export default handleCreateDraft;
