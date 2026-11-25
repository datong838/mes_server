import { randomUUID } from 'node:crypto';

export const QUALITY_PLAN_CREATE_DRAFT = 'quality.plan.createDraft' as const;

export type QualityPlanCreateDraftCommandCode = typeof QUALITY_PLAN_CREATE_DRAFT;

export type QualityPlanCreateDraftErrorCode = 'VALIDATION_ERROR' | 'IDEMPOTENCY_CONFLICT';

export class QualityPlanCreateDraftError extends Error {
  readonly code: QualityPlanCreateDraftErrorCode;
  readonly details: unknown;

  constructor(code: QualityPlanCreateDraftErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'QualityPlanCreateDraftError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface VersionedRef {
  id: string;
  expectedVersion: number;
}

export type QualityValueKind = 'numeric' | 'text' | 'boolean';

export interface CreateDraftStandard {
  clientLineKey: string;
  characteristic: VersionedRef;
  valueKind: QualityValueKind;
  uom: VersionedRef;
  lowerLimit?: string;
  upperLimit?: string;
  expectedText?: string;
  expectedBoolean?: boolean;
  sampleSize?: number;
}

export interface CreateDraftPayload {
  specRevision: VersionedRef;
  operationType: VersionedRef;
  standards: CreateDraftStandard[];
}

export interface CreateDraftCommand {
  schemaVersion: 'u21-core.1';
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string;
  dependencySnapshotId: string;
  payload: CreateDraftPayload;
}

export interface AffectedObjectSummary {
  objectType: string;
  objectId: string;
  version: number;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: QualityPlanCreateDraftCommandCode;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObjectSummary[];
}

export interface CreateDraftResult {
  draftId: string;
  draftVersion: number;
  state: 'draft';
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

export interface StoredIdempotencyRecord {
  commandCode: QualityPlanCreateDraftCommandCode;
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface IdempotencyRepository {
  find(key: string): StoredIdempotencyRecord | undefined;
  save(record: StoredIdempotencyRecord): void;
}

export class InMemoryIdempotencyRepository implements IdempotencyRepository {
  private readonly records = new Map<string, StoredIdempotencyRecord>();

  find(key: string): StoredIdempotencyRecord | undefined {
    return this.records.get(key);
  }

  save(record: StoredIdempotencyRecord): void {
    this.records.set(record.idempotencyKey, record);
  }

  clear(): void {
    this.records.clear();
  }
}

const TOP_LEVEL_KEYS = new Set<string>([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);

const PAYLOAD_KEYS = new Set<string>(['specRevision', 'operationType', 'standards']);
const REF_KEYS = new Set<string>(['id', 'expectedVersion']);
const STANDARD_KEYS = new Set<string>([
  'clientLineKey',
  'characteristic',
  'valueKind',
  'uom',
  'lowerLimit',
  'upperLimit',
  'expectedText',
  'expectedBoolean',
  'sampleSize',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const DECIMAL_RE = /^-?(?:0|[1-9][0-9]{0,13})(?:[.][0-9]{1,6})?$/;

function fail(path: string, message: string, details?: unknown): never {
  throw new QualityPlanCreateDraftError('VALIDATION_ERROR', `${path}: ${message}`, details);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(path, 'must be an object');
  }
  return value;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail(`${path}.${key}`, 'unknown property');
    }
  }
}

function assertString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    fail(path, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function assertBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    fail(path, 'must be a boolean');
  }
  return value;
}

function assertUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail(path, 'must be a uuid');
  }
  return value;
}

function assertBusinessDate(value: unknown, path: string): string {
  const text = assertString(value, path, 10, 10);
  const match = DATE_RE.exec(text);
  if (!match) {
    fail(path, 'must be a date in YYYY-MM-DD format');
  }
  const year = Number.parseInt(match[1] ?? '', 10);
  const month = Number.parseInt(match[2] ?? '', 10);
  const day = Number.parseInt(match[3] ?? '', 10);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    fail(path, 'must be a valid calendar date');
  }
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    fail(path, 'must be a valid calendar date');
  }
  return text;
}

function assertInteger(value: unknown, path: string, minimum: number, maximum?: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(path, 'must be an integer');
  }
  if (value < minimum) {
    fail(path, `must be >= ${minimum}`);
  }
  if (maximum !== undefined && value > maximum) {
    fail(path, `must be <= ${maximum}`);
  }
  return value;
}

function assertDecimalString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) {
    fail(path, 'must be a numeric(20,6) string');
  }
  return value;
}

function parseValueKind(value: unknown, path: string): QualityValueKind {
  if (value === 'numeric' || value === 'text' || value === 'boolean') {
    return value;
  }
  return fail(path, 'must be one of numeric, text, boolean');
}

function parseVersionedRef(value: unknown, path: string): VersionedRef {
  const record = assertRecord(value, path);
  assertAllowedKeys(record, REF_KEYS, path);
  return {
    id: assertUuid(record.id, `${path}.id`),
    expectedVersion: assertInteger(record.expectedVersion, `${path}.expectedVersion`, 1),
  };
}

function parseStandard(value: unknown, path: string): CreateDraftStandard {
  const record = assertRecord(value, path);
  assertAllowedKeys(record, STANDARD_KEYS, path);
  const standard: CreateDraftStandard = {
    clientLineKey: assertString(record.clientLineKey, `${path}.clientLineKey`, 1, 2000),
    characteristic: parseVersionedRef(record.characteristic, `${path}.characteristic`),
    valueKind: parseValueKind(record.valueKind, `${path}.valueKind`),
    uom: parseVersionedRef(record.uom, `${path}.uom`),
  };
  if (record.lowerLimit !== undefined) {
    standard.lowerLimit = assertDecimalString(record.lowerLimit, `${path}.lowerLimit`);
  }
  if (record.upperLimit !== undefined) {
    standard.upperLimit = assertDecimalString(record.upperLimit, `${path}.upperLimit`);
  }
  if (record.expectedText !== undefined) {
    standard.expectedText = assertString(record.expectedText, `${path}.expectedText`, 1, 2000);
  }
  if (record.expectedBoolean !== undefined) {
    standard.expectedBoolean = assertBoolean(record.expectedBoolean, `${path}.expectedBoolean`);
  }
  if (record.sampleSize !== undefined) {
    standard.sampleSize = assertInteger(record.sampleSize, `${path}.sampleSize`, 1);
  }
  return standard;
}

function parsePayload(value: unknown): CreateDraftPayload {
  const record = assertRecord(value, 'request.payload');
  assertAllowedKeys(record, PAYLOAD_KEYS, 'request.payload');
  const standardsValue = record.standards;
  if (!Array.isArray(standardsValue)) {
    fail('request.payload.standards', 'must be an array');
  }
  if (standardsValue.length < 1 || standardsValue.length > 500) {
    fail('request.payload.standards', 'must contain between 1 and 500 items');
  }
  return {
    specRevision: parseVersionedRef(record.specRevision, 'request.payload.specRevision'),
    operationType: parseVersionedRef(record.operationType, 'request.payload.operationType'),
    standards: standardsValue.map((item, index) => parseStandard(item, `request.payload.standards[${index}]`)),
  };
}

export function parseCreateDraftCommand(input: unknown): CreateDraftCommand {
  const record = assertRecord(input, 'request');
  assertAllowedKeys(record, TOP_LEVEL_KEYS, 'request');
  const schemaVersion = assertString(record.schemaVersion, 'request.schemaVersion', 1, 64);
  if (schemaVersion !== 'u21-core.1') {
    fail('request.schemaVersion', 'unsupported schemaVersion');
  }
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: assertString(record.idempotencyKey, 'request.idempotencyKey', 1, 128),
    businessDate: assertBusinessDate(record.businessDate, 'request.businessDate'),
    reason: assertString(record.reason, 'request.reason', 1, 2000),
    approvalRef: assertUuid(record.approvalRef, 'request.approvalRef'),
    dependencySnapshotId: assertUuid(record.dependencySnapshotId, 'request.dependencySnapshotId'),
    payload: parsePayload(record.payload),
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize(value[key]);
    }
    return result;
  }
  return value;
}

function fingerprintCommand(command: CreateDraftCommand): string {
  return JSON.stringify(canonicalize(command)) ?? 'undefined';
}

export interface CreateDraftServiceDependencies {
  repository: IdempotencyRepository;
  now?: () => Date;
  newId?: () => string;
}

export function createDraftService(
  dependencies: CreateDraftServiceDependencies,
): (command: CreateDraftCommand) => CreateDraftResponse {
  const now = dependencies.now ?? (() => new Date());
  const newId = dependencies.newId ?? randomUUID;
  return (command: CreateDraftCommand): CreateDraftResponse => {
    const fingerprint = fingerprintCommand(command);
    const existing = dependencies.repository.find(command.idempotencyKey);
    if (existing) {
      if (existing.commandCode !== QUALITY_PLAN_CREATE_DRAFT || existing.fingerprint !== fingerprint) {
        throw new QualityPlanCreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          'idempotency key has already been used for a different command',
        );
      }
      return {
        status: existing.response.status,
        receipt: { ...existing.response.receipt, replayed: true },
        result: { ...existing.response.result },
      };
    }

    const draftId = newId();
    const receiptId = newId();
    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: QUALITY_PLAN_CREATE_DRAFT,
        idempotencyKey: command.idempotencyKey,
        resultKind: 'draft',
        completedAt: now().toISOString(),
        replayed: false,
        affectedObjects: [
          {
            objectType: 'quality.plan',
            objectId: draftId,
            version: 1,
          },
        ],
      },
      result: {
        draftId,
        draftVersion: 1,
        state: 'draft',
      },
    };

    dependencies.repository.save({
      commandCode: QUALITY_PLAN_CREATE_DRAFT,
      idempotencyKey: command.idempotencyKey,
      fingerprint,
      response,
    });
    return response;
  };
}

export interface QualityPlanCreateDraftHandlerDependencies {
  repository?: IdempotencyRepository;
  now?: () => Date;
  newId?: () => string;
}

export type QualityPlanCreateDraftHandler = (input: unknown) => CreateDraftResponse;

export function createQualityPlanCreateDraftHandler(
  dependencies: QualityPlanCreateDraftHandlerDependencies = {},
): QualityPlanCreateDraftHandler {
  const repository = dependencies.repository ?? new InMemoryIdempotencyRepository();
  const service = createDraftService({
    repository,
    ...(dependencies.now !== undefined ? { now: dependencies.now } : {}),
    ...(dependencies.newId !== undefined ? { newId: dependencies.newId } : {}),
  });
  return (input: unknown): CreateDraftResponse => service(parseCreateDraftCommand(input));
}

export const createDraftHandler = createQualityPlanCreateDraftHandler();
export const qualityPlanCreateDraftHandler = createDraftHandler;
export const createDraft = createDraftHandler;
export const handler = createDraftHandler;
export default createDraftHandler;
