import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.trustGovernance.createDraft';
export const SCHEMA_VERSION = 'u21-trust-governance.1';

const INITIAL_COMMITTED_VERSION = '1';
const MAX_EVIDENCE_ITEMS = 500;
const BIGINT_MAX_DECIMAL = '9223372036854775807';
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/* ------------------------------------------------------------------ */
/* 错误模型                                                            */
/* ------------------------------------------------------------------ */

export type RuleErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_CONFLICT' | 'INTERNAL_ERROR';

export class RuleCommandError extends Error {
  readonly code: RuleErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: RuleErrorCode,
    message: string,
    httpStatus: number,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    Object.setPrototypeOf(this, RuleCommandError.prototype);
    this.name = 'RuleCommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function invalid(path: string, message: string): RuleCommandError {
  return new RuleCommandError('INVALID_ARGUMENT', `${path} ${message}`, 400, { path });
}

/* ------------------------------------------------------------------ */
/* 契约类型（对应 rule.trustGovernance.createDraft request/response）   */
/* ------------------------------------------------------------------ */

export interface RegisterKeyPayload {
  operation: 'register_key';
  governancePolicyRevisionId: string;
  sourceEvidenceRevisionIds: string[];
  publisherCode: string;
  keyCode: string;
  signatureAlgorithmCode: string;
  sourceDocumentRevisionId: string;
  publicKeyDigest: string;
  validFrom: string;
  validUntil: string;
  bootstrapAuthorityCode: string;
  previousKeyRevisionId?: string;
}

export interface RevokeKeyPayload {
  operation: 'revoke_key';
  governancePolicyRevisionId: string;
  sourceEvidenceRevisionIds: string[];
  keyRevisionId: string;
  keyControl: { id: string; expectedVersion: string };
}

export type TrustGovernanceDraftPayload = RegisterKeyPayload | RevokeKeyPayload;

export interface CreateDraftCommand {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string | null;
  reason: string;
  approvalRef: string | null;
  dependencySnapshotId: string | null;
  payload: TrustGovernanceDraftPayload;
}

export interface AffectedObjectRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'domain_draft';
  objectId: string;
  revisionRef: AffectedObjectRevisionRef;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
}

/* ------------------------------------------------------------------ */
/* 仓储（数据访问）                                                     */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  objectId: string;
  objectType: 'domain_draft';
  committedVersion: string;
  idempotencyKey: string;
  requestFingerprint: string;
  payload: TrustGovernanceDraftPayload;
  reason: string;
  businessDate: string | null;
  approvalRef: string | null;
  dependencySnapshotId: string | null;
  createdAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  completedAt: string;
  objectId: string;
  committedVersion: string;
}

export interface CreateDraftRepo {
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | undefined>;
  insertDraftWithReceipt(draft: DraftRecord, receipt: ReceiptRecord): Promise<void>;
  findDraft(objectId: string): Promise<DraftRecord | undefined>;
  countDrafts(): Promise<number>;
}

export class InMemoryCreateDraftRepo implements CreateDraftRepo {
  private readonly receiptsByIdempotencyKey = new Map<string, ReceiptRecord>();

  private readonly draftsById = new Map<string, DraftRecord>();

  async findReceiptByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | undefined> {
    return this.receiptsByIdempotencyKey.get(idempotencyKey);
  }

  async insertDraftWithReceipt(draft: DraftRecord, receipt: ReceiptRecord): Promise<void> {
    if (this.receiptsByIdempotencyKey.has(receipt.idempotencyKey)) {
      throw new RuleCommandError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${receipt.idempotencyKey}" has already been committed`,
        409,
        { idempotencyKey: receipt.idempotencyKey },
      );
    }
    if (this.draftsById.has(draft.objectId)) {
      throw new RuleCommandError(
        'INTERNAL_ERROR',
        `draft "${draft.objectId}" already exists`,
        500,
        { objectId: draft.objectId },
      );
    }
    this.draftsById.set(draft.objectId, draft);
    this.receiptsByIdempotencyKey.set(receipt.idempotencyKey, receipt);
  }

  async findDraft(objectId: string): Promise<DraftRecord | undefined> {
    return this.draftsById.get(objectId);
  }

  async countDrafts(): Promise<number> {
    return this.draftsById.size;
  }
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

const REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];

const REGISTER_KEY_KEYS: readonly string[] = [
  'governancePolicyRevisionId',
  'sourceEvidenceRevisionIds',
  'operation',
  'publisherCode',
  'keyCode',
  'signatureAlgorithmCode',
  'sourceDocumentRevisionId',
  'publicKeyDigest',
  'validFrom',
  'validUntil',
  'previousKeyRevisionId',
  'bootstrapAuthorityCode',
];

const REVOKE_KEY_KEYS: readonly string[] = [
  'governancePolicyRevisionId',
  'sourceEvidenceRevisionIds',
  'operation',
  'keyRevisionId',
  'keyControl',
];

const KEY_CONTROL_KEYS: readonly string[] = ['id', 'expectedVersion'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path}.${key}`, 'is not an allowed property');
    }
  }
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  max: number,
  min = 1,
): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    throw invalid(`${path}.${key}`, 'must be a string');
  }
  if (value.length < min || value.length > max) {
    throw invalid(`${path}.${key}`, `length must be between ${min} and ${max}`);
  }
  return value;
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  max: number,
  min = 1,
): string | null {
  if (obj[key] === undefined) {
    return null;
  }
  return readString(obj, key, path, max, min);
}

function readUuid(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path, 36);
  if (!UUID_RE.test(value)) {
    throw invalid(`${path}.${key}`, 'must be a UUID');
  }
  return value;
}

function readOptionalUuid(obj: Record<string, unknown>, key: string, path: string): string | null {
  const value = readOptionalString(obj, key, path, 36);
  if (value === null) {
    return null;
  }
  if (!UUID_RE.test(value)) {
    throw invalid(`${path}.${key}`, 'must be a UUID');
  }
  return value;
}

function readOptionalDate(obj: Record<string, unknown>, key: string, path: string): string | null {
  const value = readOptionalString(obj, key, path, 10, 10);
  if (value === null) {
    return null;
  }
  if (!DATE_RE.test(value)) {
    throw invalid(`${path}.${key}`, 'must be a YYYY-MM-DD date');
  }
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw invalid(`${path}.${key}`, 'must be a real calendar date');
  }
  return value;
}

function readDateTime(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path, 64);
  if (!DATE_TIME_RE.test(value)) {
    throw invalid(`${path}.${key}`, 'must be an RFC 3339 date-time with explicit offset');
  }
  if (Number.isNaN(Date.parse(value))) {
    throw invalid(`${path}.${key}`, 'must be a real date-time');
  }
  return value;
}

function readUuidList(obj: Record<string, unknown>, key: string, path: string): string[] {
  const value = obj[key];
  if (!Array.isArray(value)) {
    throw invalid(`${path}.${key}`, 'must be an array of UUIDs');
  }
  if (value.length > MAX_EVIDENCE_ITEMS) {
    throw invalid(`${path}.${key}`, `must contain at most ${MAX_EVIDENCE_ITEMS} items`);
  }
  const collected: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = value[index];
    if (typeof item !== 'string' || !UUID_RE.test(item)) {
      throw invalid(`${path}.${key}[${index}]`, 'must be a UUID');
    }
    if (seen.has(item)) {
      throw invalid(`${path}.${key}[${index}]`, 'must be unique');
    }
    seen.add(item);
    collected.push(item);
  }
  return collected;
}

function isPositiveBigintDecimal(value: string): boolean {
  if (!/^[1-9][0-9]{0,18}$/.test(value)) {
    return false;
  }
  if (value.length !== BIGINT_MAX_DECIMAL.length) {
    return value.length < BIGINT_MAX_DECIMAL.length;
  }
  return value <= BIGINT_MAX_DECIMAL;
}

function readPositiveBigintDecimal(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = readString(obj, key, path, 19);
  if (!isPositiveBigintDecimal(value)) {
    throw invalid(`${path}.${key}`, 'must be a positive signed-64-bit decimal string');
  }
  return value;
}

function parseRegisterKeyPayload(raw: Record<string, unknown>): RegisterKeyPayload {
  const path = 'body.payload';
  assertAllowedKeys(raw, REGISTER_KEY_KEYS, path);

  const governancePolicyRevisionId = readUuid(raw, 'governancePolicyRevisionId', path);
  const sourceEvidenceRevisionIds = readUuidList(raw, 'sourceEvidenceRevisionIds', path);
  const publisherCode = readString(raw, 'publisherCode', path, 128);
  const keyCode = readString(raw, 'keyCode', path, 128);
  const signatureAlgorithmCode = readString(raw, 'signatureAlgorithmCode', path, 64);
  const sourceDocumentRevisionId = readUuid(raw, 'sourceDocumentRevisionId', path);
  const publicKeyDigest = readString(raw, 'publicKeyDigest', path, 64);
  if (!SHA256_HEX_RE.test(publicKeyDigest)) {
    throw invalid(`${path}.publicKeyDigest`, 'must be 64 lowercase hexadecimal characters');
  }
  const validFrom = readDateTime(raw, 'validFrom', path);
  const validUntil = readDateTime(raw, 'validUntil', path);
  if (Date.parse(validUntil) <= Date.parse(validFrom)) {
    throw invalid(`${path}.validUntil`, 'must be strictly after validFrom');
  }
  const bootstrapAuthorityCode = readString(raw, 'bootstrapAuthorityCode', path, 128);
  const previousKeyRevisionId = readOptionalUuid(raw, 'previousKeyRevisionId', path);

  const payload: RegisterKeyPayload = {
    operation: 'register_key',
    governancePolicyRevisionId,
    sourceEvidenceRevisionIds,
    publisherCode,
    keyCode,
    signatureAlgorithmCode,
    sourceDocumentRevisionId,
    publicKeyDigest,
    validFrom,
    validUntil,
    bootstrapAuthorityCode,
  };
  if (previousKeyRevisionId !== null) {
    payload.previousKeyRevisionId = previousKeyRevisionId;
  }
  return payload;
}

function parseRevokeKeyPayload(raw: Record<string, unknown>): RevokeKeyPayload {
  const path = 'body.payload';
  assertAllowedKeys(raw, REVOKE_KEY_KEYS, path);

  const governancePolicyRevisionId = readUuid(raw, 'governancePolicyRevisionId', path);
  const sourceEvidenceRevisionIds = readUuidList(raw, 'sourceEvidenceRevisionIds', path);
  const keyRevisionId = readUuid(raw, 'keyRevisionId', path);

  const rawKeyControl = raw.keyControl;
  if (!isPlainObject(rawKeyControl)) {
    throw invalid(`${path}.keyControl`, 'must be an object');
  }
  assertAllowedKeys(rawKeyControl, KEY_CONTROL_KEYS, `${path}.keyControl`);
  const keyControlId = readUuid(rawKeyControl, 'id', `${path}.keyControl`);
  const expectedVersion = readPositiveBigintDecimal(
    rawKeyControl,
    'expectedVersion',
    `${path}.keyControl`,
  );

  return {
    operation: 'revoke_key',
    governancePolicyRevisionId,
    sourceEvidenceRevisionIds,
    keyRevisionId,
    keyControl: { id: keyControlId, expectedVersion },
  };
}

function parseDraftPayload(raw: Record<string, unknown>): TrustGovernanceDraftPayload {
  const operation = raw.operation;
  if (operation === 'register_key') {
    return parseRegisterKeyPayload(raw);
  }
  if (operation === 'revoke_key') {
    return parseRevokeKeyPayload(raw);
  }
  throw invalid('body.payload.operation', 'must be either "register_key" or "revoke_key"');
}

export function parseCreateDraftRequest(rawInput: unknown): CreateDraftCommand {
  if (!isPlainObject(rawInput)) {
    throw new RuleCommandError('INVALID_ARGUMENT', 'request body must be a JSON object', 400, {
      path: 'body',
    });
  }
  assertAllowedKeys(rawInput, REQUEST_KEYS, 'body');

  if (rawInput.schemaVersion !== SCHEMA_VERSION) {
    throw new RuleCommandError(
      'INVALID_ARGUMENT',
      `body.schemaVersion must equal "${SCHEMA_VERSION}"`,
      400,
      { path: 'body.schemaVersion' },
    );
  }

  const idempotencyKey = readString(rawInput, 'idempotencyKey', 'body', 128);
  const reason = readString(rawInput, 'reason', 'body', 2000);
  const businessDate = readOptionalDate(rawInput, 'businessDate', 'body');
  const approvalRef = readOptionalUuid(rawInput, 'approvalRef', 'body');
  const dependencySnapshotId = readOptionalUuid(rawInput, 'dependencySnapshotId', 'body');

  const rawPayload = rawInput.payload;
  if (!isPlainObject(rawPayload)) {
    throw new RuleCommandError('INVALID_ARGUMENT', 'body.payload must be a JSON object', 400, {
      path: 'body.payload',
    });
  }
  const payload = parseDraftPayload(rawPayload);

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    dependencySnapshotId,
    payload,
  };
}

/* ------------------------------------------------------------------ */
/* 请求指纹（幂等语义）                                                 */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

function fingerprintOf(command: CreateDraftCommand): string {
  const normalized = {
    schemaVersion: command.schemaVersion,
    businessDate: command.businessDate,
    reason: command.reason,
    approvalRef: command.approvalRef,
    dependencySnapshotId: command.dependencySnapshotId,
    payload: command.payload,
  };
  return createHash('sha256').update(stableStringify(normalized), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ */
/* handler 工厂：校验 → 业务 → 仓储                                     */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  repo?: CreateDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

function toResponse(receipt: ReceiptRecord, replayed: boolean): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      receiptId: receipt.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'draft',
      completedAt: receipt.completedAt,
      replayed,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: receipt.objectId,
          revisionRef: { kind: 'cas', committedVersion: receipt.committedVersion },
        },
      ],
    },
  };
}

function replayOrConflict(existing: ReceiptRecord, fingerprint: string): CreateDraftResponse {
  if (existing.requestFingerprint !== fingerprint) {
    throw new RuleCommandError(
      'IDEMPOTENCY_CONFLICT',
      'idempotencyKey was already used with a different command payload',
      409,
      { idempotencyKey: existing.idempotencyKey },
    );
  }
  return toResponse(existing, true);
}

export function createCreateDraftHandler(
  deps: CreateDraftDeps = {},
): (rawInput: unknown) => Promise<CreateDraftResponse> {
  const repo = deps.repo ?? new InMemoryCreateDraftRepo();
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const inflight = new Map<string, Promise<CreateDraftResponse>>();

  async function execute(command: CreateDraftCommand): Promise<CreateDraftResponse> {
    const fingerprint = fingerprintOf(command);

    const existing = await repo.findReceiptByIdempotencyKey(command.idempotencyKey);
    if (existing !== undefined) {
      return replayOrConflict(existing, fingerprint);
    }

    const objectId = newId();
    const receiptId = newId();
    const completedAt = now().toISOString();

    const draft: DraftRecord = {
      objectId,
      objectType: 'domain_draft',
      committedVersion: INITIAL_COMMITTED_VERSION,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint: fingerprint,
      payload: command.payload,
      reason: command.reason,
      businessDate: command.businessDate,
      approvalRef: command.approvalRef,
      dependencySnapshotId: command.dependencySnapshotId,
      createdAt: completedAt,
    };

    const receipt: ReceiptRecord = {
      receiptId,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint: fingerprint,
      completedAt,
      objectId,
      committedVersion: draft.committedVersion,
    };

    try {
      await repo.insertDraftWithReceipt(draft, receipt);
    } catch (error) {
      if (error instanceof RuleCommandError && error.code === 'IDEMPOTENCY_CONFLICT') {
        const raced = await repo.findReceiptByIdempotencyKey(command.idempotencyKey);
        if (raced !== undefined) {
          return replayOrConflict(raced, fingerprint);
        }
      }
      throw error;
    }

    return toResponse(receipt, false);
  }

  async function executeIdempotent(command: CreateDraftCommand): Promise<CreateDraftResponse> {
    const pending = inflight.get(command.idempotencyKey);
    if (pending !== undefined) {
      await pending.catch(() => undefined);
    }
    const task = execute(command);
    inflight.set(command.idempotencyKey, task);
    try {
      return await task;
    } finally {
      if (inflight.get(command.idempotencyKey) === task) {
        inflight.delete(command.idempotencyKey);
      }
    }
  }

  return async function handleCreateDraft(rawInput: unknown): Promise<CreateDraftResponse> {
    try {
      const command = parseCreateDraftRequest(rawInput);
      return await executeIdempotent(command);
    } catch (error) {
      if (error instanceof RuleCommandError) {
        throw error;
      }
      throw new RuleCommandError(
        'INTERNAL_ERROR',
        'unexpected failure while creating trust-governance draft',
        500,
        { reason: error instanceof Error ? error.message : String(error) },
      );
    }
  };
}

export const handleCreateDraft = createCreateDraftHandler();

export default handleCreateDraft;
