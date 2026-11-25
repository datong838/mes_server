/**
 * simulation.profileRegistration.createDraft
 *
 * handler (input validation + orchestration) / service (draft creation, CAS version bump)
 * / repo (idempotency ledger) are co-located in this file because the command is a single
 * write with one aggregate; the layering is kept explicit through separated functions.
 */

import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'simulation.profileRegistration.createDraft' as const;
export const SCHEMA_VERSION = 'u23-simulation-governance.design.1' as const;
export const PURPOSE_CODE = 'simulation_governance' as const;
export const BIGINT_MAX_DECIMAL = '9223372036854775807' as const;

export type ProfileRegistrationErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_OVERFLOW';

export class ProfileRegistrationError extends Error {
  readonly code: ProfileRegistrationErrorCode;
  readonly httpStatus: number;

  constructor(code: ProfileRegistrationErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'ProfileRegistrationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/* ------------------------------------------------------------------ */
/* Contract types (mirror of the frozen request/response JSON schema)  */
/* ------------------------------------------------------------------ */

export interface PublisherKeyControl {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface DraftScope {
  readonly legalEntityIds: readonly string[];
  readonly siteIds: readonly string[];
  readonly purposeCode: typeof PURPOSE_CODE;
}

export interface CreateDraftPayload {
  readonly sourcePackageRevisionId: string;
  readonly sourcePackageByteDigest: string;
  readonly publisherKeyRevisionId: string;
  readonly publisherKeyControl: PublisherKeyControl;
  readonly scope: DraftScope;
  readonly draftPolicyRevisionId: string;
  readonly sourceEvidenceRevisionIds: readonly string[];
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: CreateDraftPayload;
}

export interface CasRevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface DomainDraftObject {
  readonly objectType: 'domain_draft';
  readonly objectId: string;
  readonly revisionRef: CasRevisionRef;
}

export interface CreateDraftReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: 'draft';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly DomainDraftObject[];
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CreateDraftReceipt;
}

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BYTE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DECIMAL_POSITIVE_PATTERN = /^[1-9][0-9]{0,18}$/;
const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function fail(path: string, message: string): never {
  throw new ProfileRegistrationError('INVALID_REQUEST', 400, `${path}: ${message}`);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(path, `unexpected property "${key}"`);
    }
  }
}

function asBoundedString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string');
  }
  if (value.length < minLength) {
    fail(path, `must have length >= ${minLength}`);
  }
  if (value.length > maxLength) {
    fail(path, `must have length <= ${maxLength}`);
  }
  return value;
}

function asLiteral<T extends string>(value: unknown, path: string, expected: T): T {
  if (value !== expected) {
    fail(path, `must equal "${expected}"`);
  }
  return expected;
}

function asUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    fail(path, 'must be a UUID');
  }
  return value;
}

function asUuidArray(
  value: unknown,
  path: string,
  minItems: number,
  maxItems: number,
): string[] {
  if (!Array.isArray(value)) {
    fail(path, 'must be an array');
  }
  const items = value as unknown[];
  if (items.length < minItems) {
    fail(path, `must contain at least ${minItems} item(s)`);
  }
  if (items.length > maxItems) {
    fail(path, `must contain at most ${maxItems} item(s)`);
  }
  return items.map((item, index) => asUuid(item, `${path}[${index}]`));
}

function asByteDigest(value: unknown, path: string): string {
  if (typeof value !== 'string' || !BYTE_DIGEST_PATTERN.test(value)) {
    fail(path, 'must be a lowercase hex sha-256 digest (64 chars)');
  }
  return value;
}

function asBusinessDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !CALENDAR_DATE_PATTERN.test(value)) {
    fail(path, 'must be a date in YYYY-MM-DD format');
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    fail(path, 'must be a real calendar date');
  }
  return value;
}

function asExpectedVersion(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DECIMAL_POSITIVE_PATTERN.test(value)) {
    fail(path, 'must be a positive BIGINT decimal string (no leading zeros)');
  }
  if (BigInt(value) > BigInt(BIGINT_MAX_DECIMAL)) {
    fail(path, `must not exceed ${BIGINT_MAX_DECIMAL}`);
  }
  return value;
}

function validatePublisherKeyControl(value: unknown): PublisherKeyControl {
  const path = '$.payload.publisherKeyControl';
  const control = asObject(value, path);
  assertExactKeys(control, ['id', 'expectedVersion'], path);
  return {
    id: asUuid(control.id, `${path}.id`),
    expectedVersion: asExpectedVersion(control.expectedVersion, `${path}.expectedVersion`),
  };
}

function validateScope(value: unknown): DraftScope {
  const path = '$.payload.scope';
  const scope = asObject(value, path);
  assertExactKeys(scope, ['legalEntityIds', 'siteIds', 'purposeCode'], path);
  return {
    legalEntityIds: asUuidArray(scope.legalEntityIds, `${path}.legalEntityIds`, 1, 100),
    siteIds: asUuidArray(scope.siteIds, `${path}.siteIds`, 0, 500),
    purposeCode: asLiteral(scope.purposeCode, `${path}.purposeCode`, PURPOSE_CODE),
  };
}

function validatePayload(value: unknown): CreateDraftPayload {
  const path = '$.payload';
  const payload = asObject(value, path);
  assertExactKeys(
    payload,
    [
      'sourcePackageRevisionId',
      'sourcePackageByteDigest',
      'publisherKeyRevisionId',
      'publisherKeyControl',
      'scope',
      'draftPolicyRevisionId',
      'sourceEvidenceRevisionIds',
    ],
    path,
  );
  return {
    sourcePackageRevisionId: asUuid(payload.sourcePackageRevisionId, `${path}.sourcePackageRevisionId`),
    sourcePackageByteDigest: asByteDigest(payload.sourcePackageByteDigest, `${path}.sourcePackageByteDigest`),
    publisherKeyRevisionId: asUuid(payload.publisherKeyRevisionId, `${path}.publisherKeyRevisionId`),
    publisherKeyControl: validatePublisherKeyControl(payload.publisherKeyControl),
    scope: validateScope(payload.scope),
    draftPolicyRevisionId: asUuid(payload.draftPolicyRevisionId, `${path}.draftPolicyRevisionId`),
    sourceEvidenceRevisionIds: asUuidArray(
      payload.sourceEvidenceRevisionIds,
      `${path}.sourceEvidenceRevisionIds`,
      1,
      100,
    ),
  };
}

export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  const path = '$';
  const root = asObject(input, path);
  assertExactKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], path);
  return {
    schemaVersion: asLiteral(root.schemaVersion, `${path}.schemaVersion`, SCHEMA_VERSION),
    idempotencyKey: asBoundedString(root.idempotencyKey, `${path}.idempotencyKey`, 1, 128),
    businessDate: asBusinessDate(root.businessDate, `${path}.businessDate`),
    reason: asBoundedString(root.reason, `${path}.reason`, 1, 2000),
    payload: validatePayload(root.payload),
  };
}

/* ------------------------------------------------------------------ */
/* Repo layer: idempotency ledger for the createDraft command          */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly draftId: string;
  readonly receiptId: string;
  readonly committedVersion: string;
  readonly completedAt: string;
}

export type InsertOutcome =
  | { readonly inserted: true }
  | { readonly inserted: false; readonly existing: DraftRecord };

export interface DraftRepository {
  findByIdempotencyKey(idempotencyKey: string): Promise<DraftRecord | undefined>;
  insertIfAbsent(record: DraftRecord): Promise<InsertOutcome>;
}

export class InMemoryDraftRepository implements DraftRepository {
  private readonly records = new Map<string, DraftRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<DraftRecord | undefined> {
    return this.records.get(idempotencyKey);
  }

  async insertIfAbsent(record: DraftRecord): Promise<InsertOutcome> {
    const existing = this.records.get(record.idempotencyKey);
    if (existing !== undefined) {
      return { inserted: false, existing };
    }
    this.records.set(record.idempotencyKey, record);
    return { inserted: true };
  }

  size(): number {
    return this.records.size;
  }
}

/* ------------------------------------------------------------------ */
/* Service layer                                                       */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  readonly repo: DraftRepository;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fingerprintRequest(request: CreateDraftRequest): string {
  return stableStringify(request);
}

export function incrementVersion(version: string): string {
  const next = BigInt(version) + 1n;
  if (next > BigInt(BIGINT_MAX_DECIMAL)) {
    throw new ProfileRegistrationError(
      'VERSION_OVERFLOW',
      409,
      `$.payload.publisherKeyControl.expectedVersion: CAS version cannot be incremented beyond ${BIGINT_MAX_DECIMAL}`,
    );
  }
  return next.toString();
}

function toResponse(record: DraftRecord, replayed: boolean): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      receiptId: record.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: record.idempotencyKey,
      resultKind: 'draft',
      completedAt: record.completedAt,
      replayed,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: record.draftId,
          revisionRef: { kind: 'cas', committedVersion: record.committedVersion },
        },
      ],
    },
  };
}

function replay(record: DraftRecord, fingerprint: string, idempotencyKey: string): CreateDraftResponse {
  if (record.requestFingerprint !== fingerprint) {
    throw new ProfileRegistrationError(
      'IDEMPOTENCY_CONFLICT',
      409,
      `$.idempotencyKey: "${idempotencyKey}" was already used with a different request payload`,
    );
  }
  return toResponse(record, true);
}

export async function createDraft(
  rawInput: unknown,
  deps: CreateDraftDeps,
): Promise<CreateDraftResponse> {
  const request = validateCreateDraftRequest(rawInput);
  const fingerprint = fingerprintRequest(request);
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  const existing = await deps.repo.findByIdempotencyKey(request.idempotencyKey);
  if (existing !== undefined) {
    return replay(existing, fingerprint, request.idempotencyKey);
  }

  const record: DraftRecord = {
    idempotencyKey: request.idempotencyKey,
    requestFingerprint: fingerprint,
    draftId: newId(),
    receiptId: newId(),
    committedVersion: incrementVersion(request.payload.publisherKeyControl.expectedVersion),
    completedAt: now().toISOString(),
  };

  const outcome = await deps.repo.insertIfAbsent(record);
  if (!outcome.inserted) {
    return replay(outcome.existing, fingerprint, request.idempotencyKey);
  }
  return toResponse(record, false);
}

/* ------------------------------------------------------------------ */
/* Handler layer: error -> transport-neutral result mapping            */
/* ------------------------------------------------------------------ */

export interface ApiErrorBody {
  readonly error: {
    readonly code: ProfileRegistrationErrorCode;
    readonly message: string;
  };
}

export type CreateDraftHandlerResult =
  | { readonly ok: true; readonly status: number; readonly body: CreateDraftResponse }
  | { readonly ok: false; readonly status: number; readonly body: ApiErrorBody };

export async function createDraftHandler(
  rawInput: unknown,
  deps: CreateDraftDeps,
): Promise<CreateDraftHandlerResult> {
  try {
    const body = await createDraft(rawInput, deps);
    return { ok: true, status: 200, body };
  } catch (error) {
    if (error instanceof ProfileRegistrationError) {
      return {
        ok: false,
        status: error.httpStatus,
        body: { error: { code: error.code, message: error.message } },
      };
    }
    throw error;
  }
}
