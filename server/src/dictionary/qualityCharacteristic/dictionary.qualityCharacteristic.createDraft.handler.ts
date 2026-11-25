import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'dictionary.qualityCharacteristic.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

export type CommandErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_KEY_REUSED' | 'DUPLICATE_CODE';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

/** Domain error carrying the stable error code + JSON-schema style issue paths. */
export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly httpStatus: number;
  readonly details: readonly ValidationIssue[];

  constructor(code: CommandErrorCode, message: string, details: readonly ValidationIssue[] = []) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.details = details;
    this.httpStatus = code === 'INVALID_ARGUMENT' ? 400 : 409;
  }
}

export type ValueKind = 'numeric' | 'text' | 'boolean';

export interface UomReference {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface CreateDraftPayload {
  readonly code: string;
  readonly name: string;
  readonly valueKind: ValueKind;
  readonly uom?: UomReference;
  readonly testMethod: string;
  readonly methodEvidenceRevisionIds: readonly string[];
  readonly sourcePolicyRevisionId: string;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef?: string;
  readonly dependencySnapshotId?: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObject {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface CreateDraftReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: 'draft';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CreateDraftReceipt;
  readonly result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* validation (frozen request schema, hand-written, no runtime deps)   */
/* ------------------------------------------------------------------ */

const TOP_LEVEL_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];

const PAYLOAD_KEYS: readonly string[] = [
  'code',
  'name',
  'valueKind',
  'testMethod',
  'methodEvidenceRevisionIds',
  'sourcePolicyRevisionId',
  'uom',
];

const UOM_KEYS: readonly string[] = ['id', 'expectedVersion'];

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const MAX_EVIDENCE_REVISIONS = 500;
const MIN_EVIDENCE_REVISIONS = 1;

interface StringFieldOptions {
  readonly min?: number;
  readonly max?: number;
  readonly required?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

function rejectUnknownKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${basePath}.${key}`, message: 'is not allowed by the frozen schema' });
    }
  }
}

function readStringField(
  source: Record<string, unknown>,
  key: string,
  basePath: string,
  issues: ValidationIssue[],
  options: StringFieldOptions = {},
): string | undefined {
  const path = `${basePath}.${key}`;
  const raw = source[key];
  if (raw === undefined) {
    if (options.required !== false) {
      issues.push({ path, message: 'is required' });
    }
    return undefined;
  }
  if (typeof raw !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (raw.length < min) {
    issues.push({ path, message: `must contain at least ${min} character(s)` });
    return undefined;
  }
  if (raw.length > max) {
    issues.push({ path, message: `must contain at most ${max} character(s)` });
    return undefined;
  }
  return raw;
}

function readUuidField(
  source: Record<string, unknown>,
  key: string,
  basePath: string,
  issues: ValidationIssue[],
  required: boolean,
): string | undefined {
  const value = readStringField(source, key, basePath, issues, { min: 1, max: 2000, required });
  if (value === undefined) {
    return undefined;
  }
  if (!UUID_PATTERN.test(value)) {
    issues.push({ path: `${basePath}.${key}`, message: 'must be a UUID string' });
    return undefined;
  }
  return value;
}

function readValueKind(
  source: Record<string, unknown>,
  issues: ValidationIssue[],
): ValueKind | undefined {
  const raw = source['valueKind'];
  if (raw === undefined) {
    issues.push({ path: '$.payload.valueKind', message: 'is required' });
    return undefined;
  }
  if (raw === 'numeric' || raw === 'text' || raw === 'boolean') {
    return raw;
  }
  issues.push({
    path: '$.payload.valueKind',
    message: "must be one of 'numeric' | 'text' | 'boolean'",
  });
  return undefined;
}

function readEvidenceRevisionIds(
  source: Record<string, unknown>,
  issues: ValidationIssue[],
): string[] | undefined {
  const raw = source['methodEvidenceRevisionIds'];
  if (raw === undefined) {
    issues.push({ path: '$.payload.methodEvidenceRevisionIds', message: 'is required' });
    return undefined;
  }
  if (!Array.isArray(raw)) {
    issues.push({ path: '$.payload.methodEvidenceRevisionIds', message: 'must be an array' });
    return undefined;
  }
  if (raw.length < MIN_EVIDENCE_REVISIONS || raw.length > MAX_EVIDENCE_REVISIONS) {
    issues.push({
      path: '$.payload.methodEvidenceRevisionIds',
      message: `must contain between ${MIN_EVIDENCE_REVISIONS} and ${MAX_EVIDENCE_REVISIONS} items`,
    });
    return undefined;
  }
  const collected: string[] = [];
  let valid = true;
  raw.forEach((item: unknown, index: number) => {
    if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
      issues.push({
        path: `$.payload.methodEvidenceRevisionIds[${index}]`,
        message: 'must be a UUID string',
      });
      valid = false;
      return;
    }
    collected.push(item);
  });
  return valid ? collected : undefined;
}

function readUom(
  source: Record<string, unknown>,
  issues: ValidationIssue[],
): UomReference | undefined {
  const raw = source['uom'];
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    issues.push({ path: '$.payload.uom', message: 'must be a JSON object' });
    return undefined;
  }
  rejectUnknownKeys(raw, UOM_KEYS, '$.payload.uom', issues);
  const id = readUuidField(raw, 'id', '$.payload.uom', issues, true);

  const versionRaw = raw['expectedVersion'];
  let expectedVersion: number | undefined;
  if (versionRaw === undefined) {
    issues.push({ path: '$.payload.uom.expectedVersion', message: 'is required' });
  } else if (typeof versionRaw !== 'number' || !Number.isInteger(versionRaw) || versionRaw < 1) {
    issues.push({ path: '$.payload.uom.expectedVersion', message: 'must be an integer >= 1' });
  } else {
    expectedVersion = versionRaw;
  }

  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function validatePayload(
  source: Record<string, unknown>,
  issues: ValidationIssue[],
): CreateDraftPayload | undefined {
  rejectUnknownKeys(source, PAYLOAD_KEYS, '$.payload', issues);

  const code = readStringField(source, 'code', '$.payload', issues, { min: 1, max: 2000 });
  const name = readStringField(source, 'name', '$.payload', issues, { min: 1, max: 2000 });
  const valueKind = readValueKind(source, issues);
  const testMethod = readStringField(source, 'testMethod', '$.payload', issues, { min: 1, max: 2000 });
  const evidenceIds = readEvidenceRevisionIds(source, issues);
  const sourcePolicyRevisionId = readUuidField(source, 'sourcePolicyRevisionId', '$.payload', issues, true);
  const uom = readUom(source, issues);

  if (valueKind === 'numeric' && source['uom'] === undefined) {
    issues.push({ path: '$.payload.uom', message: "is required when valueKind is 'numeric'" });
  }
  if (valueKind !== undefined && valueKind !== 'numeric' && source['uom'] !== undefined) {
    issues.push({ path: '$.payload.uom', message: "is forbidden when valueKind is not 'numeric'" });
  }

  if (
    code === undefined ||
    name === undefined ||
    valueKind === undefined ||
    testMethod === undefined ||
    evidenceIds === undefined ||
    sourcePolicyRevisionId === undefined
  ) {
    return undefined;
  }
  if (valueKind === 'numeric' && uom === undefined) {
    return undefined;
  }

  return {
    code,
    name,
    valueKind,
    ...(uom !== undefined ? { uom } : {}),
    testMethod,
    methodEvidenceRevisionIds: evidenceIds,
    sourcePolicyRevisionId,
  };
}

/** Validates an untrusted body against the frozen `createDraft` request schema. */
export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  if (!isPlainObject(input)) {
    throw new CommandError('INVALID_ARGUMENT', 'request body must be a JSON object', [
      { path: '$', message: 'must be a JSON object' },
    ]);
  }

  const issues: ValidationIssue[] = [];
  rejectUnknownKeys(input, TOP_LEVEL_KEYS, '$', issues);

  if (input['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readStringField(input, 'idempotencyKey', '$', issues, { min: 1, max: 128 });
  const businessDate = readStringField(input, 'businessDate', '$', issues, { min: 1, max: 64 });
  if (businessDate !== undefined && !isIsoCalendarDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: 'must be a calendar date formatted as YYYY-MM-DD' });
  }
  const reason = readStringField(input, 'reason', '$', issues, { min: 1, max: 2000 });
  const approvalRef = readUuidField(input, 'approvalRef', '$', issues, false);
  const dependencySnapshotId = readUuidField(input, 'dependencySnapshotId', '$', issues, false);

  const payloadInput = input['payload'];
  let payload: CreateDraftPayload | undefined;
  if (!isPlainObject(payloadInput)) {
    issues.push({ path: '$.payload', message: 'must be a JSON object' });
  } else {
    payload = validatePayload(payloadInput, issues);
  }

  if (issues.length > 0) {
    throw new CommandError('INVALID_ARGUMENT', 'request failed schema validation', issues);
  }

  if (
    payload === undefined ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined
  ) {
    throw new CommandError('INVALID_ARGUMENT', 'request could not be normalised', [
      { path: '$', message: 'request could not be normalised' },
    ]);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    ...(approvalRef !== undefined ? { approvalRef } : {}),
    ...(dependencySnapshotId !== undefined ? { dependencySnapshotId } : {}),
    payload,
  };
}

/* ------------------------------------------------------------------ */
/* repo (in-memory data access; replaceable through dependency inject) */
/* ------------------------------------------------------------------ */

export interface QualityCharacteristicDraft {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly code: string;
  readonly name: string;
  readonly businessDate: string;
  readonly createdAt: string;
}

export interface StoredReceipt {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly receipt: CreateDraftReceipt;
  readonly result: CreateDraftResult;
}

export interface CreateDraftStore {
  findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveReceipt(entry: StoredReceipt): Promise<void>;
  findDraftByCodeAndBusinessDate(
    code: string,
    businessDate: string,
  ): Promise<QualityCharacteristicDraft | undefined>;
  insertDraft(draft: QualityCharacteristicDraft): Promise<void>;
}

export function createInMemoryCreateDraftStore(): CreateDraftStore {
  const receipts = new Map<string, StoredReceipt>();
  const drafts = new Map<string, QualityCharacteristicDraft>();
  const draftsByCode = new Map<string, string>();

  return {
    async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
      return receipts.get(idempotencyKey);
    },
    async saveReceipt(entry: StoredReceipt): Promise<void> {
      receipts.set(entry.idempotencyKey, entry);
    },
    async findDraftByCodeAndBusinessDate(
      code: string,
      businessDate: string,
    ): Promise<QualityCharacteristicDraft | undefined> {
      const draftId = draftsByCode.get(`${businessDate}::${code}`);
      return draftId === undefined ? undefined : drafts.get(draftId);
    },
    async insertDraft(draft: QualityCharacteristicDraft): Promise<void> {
      drafts.set(draft.draftId, draft);
      draftsByCode.set(`${draft.businessDate}::${draft.code}`, draft.draftId);
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler (orchestration)                                             */
/* ------------------------------------------------------------------ */

export interface CreateDraftDependencies {
  readonly store?: CreateDraftStore;
  readonly now?: () => Date;
  readonly nextId?: () => string;
}

function canonicalizeRequest(request: CreateDraftRequest): string {
  return JSON.stringify({
    schemaVersion: request.schemaVersion,
    idempotencyKey: request.idempotencyKey,
    businessDate: request.businessDate,
    reason: request.reason,
    approvalRef: request.approvalRef ?? null,
    dependencySnapshotId: request.dependencySnapshotId ?? null,
    payload: {
      code: request.payload.code,
      name: request.payload.name,
      valueKind: request.payload.valueKind,
      uom:
        request.payload.uom === undefined
          ? null
          : { id: request.payload.uom.id, expectedVersion: request.payload.uom.expectedVersion },
      testMethod: request.payload.testMethod,
      methodEvidenceRevisionIds: [...request.payload.methodEvidenceRevisionIds],
      sourcePolicyRevisionId: request.payload.sourcePolicyRevisionId,
    },
  });
}

const defaultStore: CreateDraftStore = createInMemoryCreateDraftStore();

/**
 * dictionary.qualityCharacteristic.createDraft
 * Creates a quality-characteristic draft definition and returns an idempotent command receipt.
 */
export async function createDraft(
  rawInput: unknown,
  deps: CreateDraftDependencies = {},
): Promise<CreateDraftResponse> {
  const store = deps.store ?? defaultStore;
  const now = deps.now ?? (() => new Date());
  const nextId = deps.nextId ?? (() => randomUUID());

  const request = validateCreateDraftRequest(rawInput);
  const fingerprint = canonicalizeRequest(request);

  const existing = await store.findReceipt(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new CommandError(
        'IDEMPOTENCY_KEY_REUSED',
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request body`,
        [{ path: '$.idempotencyKey', message: 'already used with a different request body' }],
      );
    }
    return {
      status: 'completed',
      receipt: { ...existing.receipt, replayed: true },
      result: existing.result,
    };
  }

  const duplicated = await store.findDraftByCodeAndBusinessDate(
    request.payload.code,
    request.businessDate,
  );
  if (duplicated !== undefined) {
    throw new CommandError(
      'DUPLICATE_CODE',
      `quality characteristic code "${request.payload.code}" already exists on business date ${request.businessDate}`,
      [{ path: '$.payload.code', message: 'already used on this business date' }],
    );
  }

  const completedAt = now().toISOString();
  const draftId = nextId();
  const draft: QualityCharacteristicDraft = {
    draftId,
    draftVersion: 1,
    code: request.payload.code,
    name: request.payload.name,
    businessDate: request.businessDate,
    createdAt: completedAt,
  };
  await store.insertDraft(draft);

  const receipt: CreateDraftReceipt = {
    receiptId: nextId(),
    commandCode: COMMAND_CODE,
    idempotencyKey: request.idempotencyKey,
    resultKind: 'draft',
    completedAt,
    replayed: false,
    affectedObjects: [
      {
        objectType: 'dictionary.qualityCharacteristic',
        objectId: draft.draftId,
        version: draft.draftVersion,
      },
    ],
  };
  const result: CreateDraftResult = { draftId: draft.draftId, draftVersion: draft.draftVersion };

  await store.saveReceipt({
    idempotencyKey: request.idempotencyKey,
    fingerprint,
    receipt,
    result,
  });

  return { status: 'completed', receipt, result };
}

export interface CreateDraftHandler {
  readonly commandCode: typeof COMMAND_CODE;
  handle(rawInput: unknown): Promise<CreateDraftResponse>;
}

/** Route-facing handler factory: validation + orchestration live in `createDraft`. */
export function createQualityCharacteristicCreateDraftHandler(
  deps: CreateDraftDependencies = {},
): CreateDraftHandler {
  return {
    commandCode: COMMAND_CODE,
    handle: (rawInput: unknown) => createDraft(rawInput, deps),
  };
}
