import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'master.mold.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

export interface MasterMoldObjectRef {
  id: string;
  expectedVersion: number;
}

export interface MasterMoldCreateDraftFields {
  siteId: MasterMoldObjectRef;
  code: string;
  itemId?: MasterMoldObjectRef;
  ownerPartnerId?: MasterMoldObjectRef;
  cavityCount: number;
}

export interface MasterMoldCreateDraftPayload {
  target?: MasterMoldObjectRef;
  fields: MasterMoldCreateDraftFields;
  sourceEvidenceRevisionIds: string[];
  policyRevisionId: string;
}

export interface MasterMoldCreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: MasterMoldCreateDraftPayload;
}

export interface MasterMoldAffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface MasterMoldCreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: MasterMoldAffectedObject[];
}

export interface MasterMoldCreateDraftResult {
  draftId: string;
  draftVersion: number;
  changeKind: 'create' | 'amend';
}

export interface MasterMoldCreateDraftResponse {
  status: 'completed';
  receipt: MasterMoldCreateDraftReceipt;
  result: MasterMoldCreateDraftResult;
}

export type MasterMoldCreateDraftErrorCode =
  | 'INVALID_INPUT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export class MasterMoldCreateDraftError extends Error {
  public readonly code: MasterMoldCreateDraftErrorCode;
  public readonly details?: Record<string, unknown>;

  public constructor(
    code: MasterMoldCreateDraftErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MasterMoldCreateDraftError';
    this.code = code;
    this.details = details;
  }
}

export interface MasterMoldCreateDraftHandlerDeps {
  now?: () => Date;
  newId?: () => string;
}

interface MasterMoldDraftRecord {
  draftId: string;
  draftVersion: number;
  changeKind: 'create' | 'amend';
  siteId: string;
  code: string;
  cavityCount: number;
  sourceEvidenceRevisionIds: readonly string[];
  policyRevisionId: string;
  createdAt: string;
}

interface StoredExecution {
  fingerprint: string;
  response: MasterMoldCreateDraftResponse;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function fail(path: string, message: string): never {
  throw new MasterMoldCreateDraftError('INVALID_INPUT', `${path}: ${message}`, {
    path,
    reason: message,
  });
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function assertNoAdditional(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      fail(`${path}.${key}`, 'additional property is not allowed');
    }
  }
}

function requireProperty(record: Record<string, unknown>, key: string, path: string): unknown {
  if (!hasOwn(record, key)) {
    fail(path, 'is required');
  }
  return record[key];
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = requireProperty(record, key, path);
  if (typeof value !== 'string') {
    fail(path, 'must be a string');
  }
  if (value.length < minLength) {
    fail(path, `must have at least ${minLength} characters`);
  }
  if (value.length > maxLength) {
    fail(path, `must have at most ${maxLength} characters`);
  }
  return value;
}

function requireInteger(
  record: Record<string, unknown>,
  key: string,
  path: string,
  minValue: number,
  maxValue: number,
): number {
  const value = requireProperty(record, key, path);
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(path, 'must be an integer');
  }
  if (value < minValue) {
    fail(path, `must be greater than or equal to ${minValue}`);
  }
  if (value > maxValue) {
    fail(path, `must be less than or equal to ${maxValue}`);
  }
  return value;
}

function validateUuid(value: string, path: string): void {
  if (!UUID_PATTERN.test(value)) {
    fail(path, 'must be a valid UUID');
  }
}

function validateUuidStringValue(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string');
  }
  validateUuid(value, path);
  return value;
}

function requireUuidString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = requireString(record, key, path, 1, 64);
  validateUuid(value, path);
  return value;
}

function requireObjectProperty(
  record: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> {
  const value = requireProperty(record, key, path);
  return asRecord(value, path);
}

function requireUuidArray(
  record: Record<string, unknown>,
  key: string,
  path: string,
  minItems: number,
  maxItems: number,
): string[] {
  const value = requireProperty(record, key, path);
  if (!Array.isArray(value)) {
    fail(path, 'must be an array');
  }
  if (value.length < minItems) {
    fail(path, `must contain at least ${minItems} items`);
  }
  if (value.length > maxItems) {
    fail(path, `must contain at most ${maxItems} items`);
  }
  return value.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== 'string') {
      fail(itemPath, 'must be a string');
    }
    validateUuid(item, itemPath);
    return item;
  });
}

function validateObjectRef(value: unknown, path: string): MasterMoldObjectRef {
  const record = asRecord(value, path);
  assertNoAdditional(record, ['id', 'expectedVersion'], path);
  const id = requireString(record, 'id', `${path}.id`, 1, 64);
  validateUuid(id, `${path}.id`);
  const expectedVersion = requireInteger(record, 'expectedVersion', `${path}.expectedVersion`, 1, 2147483647);
  return { id, expectedVersion };
}

function isIsoDate(value: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) {
    return false;
  }
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed)) {
    return false;
  }
  return new Date(parsed).toISOString().slice(0, 10) === value;
}

function validateRequest(input: unknown): MasterMoldCreateDraftRequest {
  const root = asRecord(input, '$');
  assertNoAdditional(
    root,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'approvalRef', 'dependencySnapshotId', 'payload'],
    '$',
  );

  const schemaVersion = requireString(root, 'schemaVersion', '$.schemaVersion', 1, 64);
  if (schemaVersion !== SCHEMA_VERSION) {
    fail('$.schemaVersion', `must equal ${SCHEMA_VERSION}`);
  }

  const idempotencyKey = requireString(root, 'idempotencyKey', '$.idempotencyKey', 1, 128);
  const businessDate = requireString(root, 'businessDate', '$.businessDate', 10, 10);
  if (!isIsoDate(businessDate)) {
    fail('$.businessDate', 'must be a valid ISO date (YYYY-MM-DD)');
  }
  const reason = requireString(root, 'reason', '$.reason', 1, 2000);

  let approvalRef: string | undefined;
  if (hasOwn(root, 'approvalRef')) {
    approvalRef = validateUuidStringValue(root.approvalRef, '$.approvalRef');
  }

  let dependencySnapshotId: string | undefined;
  if (hasOwn(root, 'dependencySnapshotId')) {
    dependencySnapshotId = validateUuidStringValue(root.dependencySnapshotId, '$.dependencySnapshotId');
  }

  const payloadRaw = requireObjectProperty(root, 'payload', '$.payload');
  assertNoAdditional(payloadRaw, ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'], '$.payload');

  let target: MasterMoldObjectRef | undefined;
  if (hasOwn(payloadRaw, 'target')) {
    target = validateObjectRef(payloadRaw.target, '$.payload.target');
  }

  const fieldsRaw = requireObjectProperty(payloadRaw, 'fields', '$.payload.fields');
  assertNoAdditional(fieldsRaw, ['siteId', 'code', 'itemId', 'ownerPartnerId', 'cavityCount'], '$.payload.fields');

  const siteId = validateObjectRef(
    requireProperty(fieldsRaw, 'siteId', '$.payload.fields.siteId'),
    '$.payload.fields.siteId',
  );
  const code = requireString(fieldsRaw, 'code', '$.payload.fields.code', 1, 64);

  let itemId: MasterMoldObjectRef | undefined;
  if (hasOwn(fieldsRaw, 'itemId')) {
    itemId = validateObjectRef(fieldsRaw.itemId, '$.payload.fields.itemId');
  }

  let ownerPartnerId: MasterMoldObjectRef | undefined;
  if (hasOwn(fieldsRaw, 'ownerPartnerId')) {
    ownerPartnerId = validateObjectRef(fieldsRaw.ownerPartnerId, '$.payload.fields.ownerPartnerId');
  }

  const cavityCount = requireInteger(fieldsRaw, 'cavityCount', '$.payload.fields.cavityCount', 1, 2147483647);

  const fields: MasterMoldCreateDraftFields = { siteId, code, cavityCount };
  if (itemId !== undefined) {
    fields.itemId = itemId;
  }
  if (ownerPartnerId !== undefined) {
    fields.ownerPartnerId = ownerPartnerId;
  }

  const sourceEvidenceRevisionIds = requireUuidArray(
    payloadRaw,
    'sourceEvidenceRevisionIds',
    '$.payload.sourceEvidenceRevisionIds',
    1,
    500,
  );
  const policyRevisionId = requireUuidString(payloadRaw, 'policyRevisionId', '$.payload.policyRevisionId');

  const payload: MasterMoldCreateDraftPayload = { fields, sourceEvidenceRevisionIds, policyRevisionId };
  if (target !== undefined) {
    payload.target = target;
  }

  const request: MasterMoldCreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload,
  };
  if (approvalRef !== undefined) {
    request.approvalRef = approvalRef;
  }
  if (dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = dependencySnapshotId;
  }
  return request;
}

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? String(value) : serialized;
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

function cloneResponse(
  response: MasterMoldCreateDraftResponse,
  replayed: boolean,
): MasterMoldCreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      ...response.receipt,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({ ...object })),
    },
    result: { ...response.result },
  };
}

export class MasterMoldCreateDraftHandler {
  private readonly idempotency = new Map<string, StoredExecution>();
  private readonly drafts = new Map<string, MasterMoldDraftRecord>();
  private readonly now: () => Date;
  private readonly newId: () => string;

  public constructor(deps: MasterMoldCreateDraftHandlerDeps = {}) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  public execute(input: unknown): MasterMoldCreateDraftResponse {
    const request = validateRequest(input);
    const fingerprint = stableStringify(request);

    const existing = this.idempotency.get(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new MasterMoldCreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey was already used with a different request',
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return cloneResponse(existing.response, true);
    }

    const receiptId = this.newId();
    const draftId = this.newId();
    const completedAt = this.now().toISOString();
    const changeKind: 'create' | 'amend' = request.payload.target === undefined ? 'create' : 'amend';
    const draftVersion = 1;

    const record: MasterMoldDraftRecord = {
      draftId,
      draftVersion,
      changeKind,
      siteId: request.payload.fields.siteId.id,
      code: request.payload.fields.code,
      cavityCount: request.payload.fields.cavityCount,
      sourceEvidenceRevisionIds: request.payload.sourceEvidenceRevisionIds,
      policyRevisionId: request.payload.policyRevisionId,
      createdAt: completedAt,
    };
    this.drafts.set(draftId, record);

    const response: MasterMoldCreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt,
        replayed: false,
        affectedObjects: [
          {
            objectType: 'master.mold.draft',
            objectId: draftId,
            version: draftVersion,
          },
        ],
      },
      result: {
        draftId,
        draftVersion,
        changeKind,
      },
    };

    this.idempotency.set(request.idempotencyKey, { fingerprint, response });
    return cloneResponse(response, false);
  }

  public getDraft(draftId: string): MasterMoldDraftRecord | undefined {
    return this.drafts.get(draftId);
  }
}

export const masterMoldCreateDraftHandler = new MasterMoldCreateDraftHandler();

export function handleMasterMoldCreateDraft(
  input: unknown,
  deps?: MasterMoldCreateDraftHandlerDeps,
): MasterMoldCreateDraftResponse {
  if (deps === undefined) {
    return masterMoldCreateDraftHandler.execute(input);
  }
  return new MasterMoldCreateDraftHandler(deps).execute(input);
}

export const createDraft = handleMasterMoldCreateDraft;

export default masterMoldCreateDraftHandler;
