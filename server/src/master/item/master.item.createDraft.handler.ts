import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'master.item.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

export const ITEM_KINDS = ['raw', 'profile', 'semi', 'finished', 'packaging', 'spare', 'scrap'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const TRACKING_MODES = ['none', 'lot', 'serial'] as const;
export type TrackingMode = (typeof TRACKING_MODES)[number];

export type ChangeKind = 'create' | 'amend';

export interface VersionedRef {
  id: string;
  expectedVersion: number;
}

export interface DraftFields {
  code: string;
  name: string;
  itemKind: ItemKind;
  categoryCode?: string;
  primaryUomId: VersionedRef;
  trackingMode: TrackingMode;
}

export interface CreateDraftPayload {
  target?: VersionedRef;
  fields: DraftFields;
  sourceEvidenceRevisionIds: string[];
  policyRevisionId: string;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: CreateDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface DraftResult {
  draftId: string;
  draftVersion: number;
  changeKind: ChangeKind;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof COMMAND_CODE;
    idempotencyKey: string;
    resultKind: 'draft';
    completedAt: string;
    replayed: boolean;
    affectedObjects: AffectedObject[];
  };
  result: DraftResult;
}

export interface CommandContext {
  tenantId: string;
  actorId?: string;
  traceId?: string;
}

export interface CommandErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export type HandleResult =
  | { ok: true; httpStatus: 200; body: CreateDraftResponse }
  | { ok: false; httpStatus: number; body: CommandErrorBody };

export interface DraftRecord {
  draftId: string;
  tenantId: string;
  draftVersion: number;
  changeKind: ChangeKind;
  itemCode: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
  createdAt: string;
  createdBy?: string;
}

export interface StoredReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  requestFingerprint: string;
  affectedObjects: AffectedObject[];
  result: DraftResult;
}

/** 数据访问层：草稿、命令回执与主数据对象版本。 */
export interface MasterItemDraftRepo {
  findReceipt(tenantId: string, idempotencyKey: string): StoredReceipt | undefined;
  saveReceipt(tenantId: string, receipt: StoredReceipt): void;
  saveDraft(draft: DraftRecord): void;
  findDraft(tenantId: string, draftId: string): DraftRecord | undefined;
  countDrafts(tenantId: string): number;
  getItemVersion(tenantId: string, itemId: string): number | undefined;
  putItem(tenantId: string, itemId: string, version: number): void;
}

export class InMemoryMasterItemDraftRepo implements MasterItemDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly itemVersions = new Map<string, number>();

  private static receiptKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  private static draftKey(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  private static itemKey(tenantId: string, itemId: string): string {
    return `${tenantId}::${itemId}`;
  }

  findReceipt(tenantId: string, idempotencyKey: string): StoredReceipt | undefined {
    return this.receipts.get(InMemoryMasterItemDraftRepo.receiptKey(tenantId, idempotencyKey));
  }

  saveReceipt(tenantId: string, receipt: StoredReceipt): void {
    this.receipts.set(InMemoryMasterItemDraftRepo.receiptKey(tenantId, receipt.idempotencyKey), receipt);
  }

  saveDraft(draft: DraftRecord): void {
    this.drafts.set(InMemoryMasterItemDraftRepo.draftKey(draft.tenantId, draft.draftId), draft);
  }

  findDraft(tenantId: string, draftId: string): DraftRecord | undefined {
    return this.drafts.get(InMemoryMasterItemDraftRepo.draftKey(tenantId, draftId));
  }

  countDrafts(tenantId: string): number {
    let count = 0;
    for (const draft of this.drafts.values()) {
      if (draft.tenantId === tenantId) {
        count += 1;
      }
    }
    return count;
  }

  getItemVersion(tenantId: string, itemId: string): number | undefined {
    return this.itemVersions.get(InMemoryMasterItemDraftRepo.itemKey(tenantId, itemId));
  }

  putItem(tenantId: string, itemId: string, version: number): void {
    this.itemVersions.set(InMemoryMasterItemDraftRepo.itemKey(tenantId, itemId), version);
  }
}

export class MasterItemCommandError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details?: unknown;

  constructor(code: string, message: string, httpStatus: number, details?: unknown) {
    super(message);
    this.name = 'MasterItemCommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function isIsoDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]!);
  const month = Number(match[2]!);
  const day = Number(match[3]!);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function validationError(message: string, path: string): MasterItemCommandError {
  return new MasterItemCommandError('VALIDATION_ERROR', message, 400, { path });
}

function ensureObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw validationError(`${path} must be an object`, path);
  }
  return value as Record<string, unknown>;
}

function ensureAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw validationError(`${path}.${key} is not an allowed property`, `${path}.${key}`);
    }
  }
}

interface StringRule {
  min?: number;
  max?: number;
  format?: 'uuid' | 'date';
}

function readString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  rule: StringRule = {},
  required = true,
): string | undefined {
  const raw = record[key];
  const fieldPath = `${path}.${key}`;
  if (raw === undefined) {
    if (required) {
      throw validationError(`${fieldPath} is required`, fieldPath);
    }
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw validationError(`${fieldPath} must be a string`, fieldPath);
  }
  const min = rule.min ?? 0;
  const max = rule.max ?? Number.MAX_SAFE_INTEGER;
  if (raw.length < min || raw.length > max) {
    throw validationError(`${fieldPath} length must be between ${min} and ${max}`, fieldPath);
  }
  if (rule.format === 'uuid' && !isUuid(raw)) {
    throw validationError(`${fieldPath} must be a uuid`, fieldPath);
  }
  if (rule.format === 'date' && !isIsoDate(raw)) {
    throw validationError(`${fieldPath} must be an ISO date (YYYY-MM-DD)`, fieldPath);
  }
  return raw;
}

function readInteger(
  record: Record<string, unknown>,
  key: string,
  path: string,
  minimum: number,
): number {
  const raw = record[key];
  const fieldPath = `${path}.${key}`;
  if (raw === undefined) {
    throw validationError(`${fieldPath} is required`, fieldPath);
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw validationError(`${fieldPath} must be an integer`, fieldPath);
  }
  if (raw < minimum) {
    throw validationError(`${fieldPath} must be >= ${minimum}`, fieldPath);
  }
  return raw;
}

function readUuidArray(
  record: Record<string, unknown>,
  key: string,
  path: string,
  minItems: number,
  maxItems: number,
): string[] {
  const raw = record[key];
  const fieldPath = `${path}.${key}`;
  if (raw === undefined) {
    throw validationError(`${fieldPath} is required`, fieldPath);
  }
  if (!Array.isArray(raw)) {
    throw validationError(`${fieldPath} must be an array`, fieldPath);
  }
  if (raw.length < minItems || raw.length > maxItems) {
    throw validationError(
      `${fieldPath} must contain between ${minItems} and ${maxItems} items`,
      fieldPath,
    );
  }
  return raw.map((item, index) => {
    if (typeof item !== 'string' || !isUuid(item)) {
      throw validationError(`${fieldPath}[${index}] must be a uuid`, `${fieldPath}[${index}]`);
    }
    return item;
  });
}

function parseVersionedRef(value: unknown, path: string): VersionedRef {
  const record = ensureObject(value, path);
  ensureAllowedKeys(record, ['id', 'expectedVersion'], path);
  const id = readString(record, 'id', path, { format: 'uuid' })!;
  const expectedVersion = readInteger(record, 'expectedVersion', path, 1);
  return { id, expectedVersion };
}

function parseFields(value: unknown, path: string): DraftFields {
  const record = ensureObject(value, path);
  ensureAllowedKeys(
    record,
    ['code', 'name', 'itemKind', 'categoryCode', 'primaryUomId', 'trackingMode'],
    path,
  );
  const code = readString(record, 'code', path, { min: 1, max: 64 })!;
  const name = readString(record, 'name', path, { min: 1, max: 200 })!;
  const itemKindRaw = readString(record, 'itemKind', path, { min: 1, max: 64 })!;
  if (!(ITEM_KINDS as readonly string[]).includes(itemKindRaw)) {
    throw validationError(
      `${path}.itemKind must be one of ${ITEM_KINDS.join('/')}`,
      `${path}.itemKind`,
    );
  }
  const categoryCode = readString(record, 'categoryCode', path, { min: 1, max: 64 }, false);
  if (record['primaryUomId'] === undefined) {
    throw validationError(`${path}.primaryUomId is required`, `${path}.primaryUomId`);
  }
  const primaryUomId = parseVersionedRef(record['primaryUomId'], `${path}.primaryUomId`);
  const trackingModeRaw = readString(record, 'trackingMode', path, { min: 1, max: 64 })!;
  if (!(TRACKING_MODES as readonly string[]).includes(trackingModeRaw)) {
    throw validationError(
      `${path}.trackingMode must be one of ${TRACKING_MODES.join('/')}`,
      `${path}.trackingMode`,
    );
  }
  const fields: DraftFields = {
    code,
    name,
    itemKind: itemKindRaw as ItemKind,
    primaryUomId,
    trackingMode: trackingModeRaw as TrackingMode,
  };
  if (categoryCode !== undefined) {
    fields.categoryCode = categoryCode;
  }
  return fields;
}

function parsePayload(value: unknown): CreateDraftPayload {
  const path = 'request.payload';
  const record = ensureObject(value, path);
  ensureAllowedKeys(
    record,
    ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'],
    path,
  );
  if (record['fields'] === undefined) {
    throw validationError(`${path}.fields is required`, `${path}.fields`);
  }
  const fields = parseFields(record['fields'], `${path}.fields`);
  const sourceEvidenceRevisionIds = readUuidArray(
    record,
    'sourceEvidenceRevisionIds',
    path,
    1,
    500,
  );
  const policyRevisionId = readString(record, 'policyRevisionId', path, { format: 'uuid' })!;
  const payload: CreateDraftPayload = { fields, sourceEvidenceRevisionIds, policyRevisionId };
  const rawTarget = record['target'];
  if (rawTarget !== undefined) {
    payload.target = parseVersionedRef(rawTarget, `${path}.target`);
  }
  return payload;
}

/** handler 层入参校验：严格按冻结的 request schema 校验（additionalProperties=false）。 */
export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  const path = 'request';
  const record = ensureObject(input, path);
  ensureAllowedKeys(
    record,
    [
      'schemaVersion',
      'idempotencyKey',
      'businessDate',
      'reason',
      'approvalRef',
      'dependencySnapshotId',
      'payload',
    ],
    path,
  );

  const schemaVersion = readString(record, 'schemaVersion', path)!;
  if (schemaVersion !== SCHEMA_VERSION) {
    throw validationError(`${path}.schemaVersion must be "${SCHEMA_VERSION}"`, `${path}.schemaVersion`);
  }
  const idempotencyKey = readString(record, 'idempotencyKey', path, { min: 1, max: 128 })!;
  const businessDate = readString(record, 'businessDate', path, { format: 'date' })!;
  const reason = readString(record, 'reason', path, { min: 1, max: 2000 })!;
  const approvalRef = readString(record, 'approvalRef', path, { format: 'uuid' }, false);
  const dependencySnapshotId = readString(
    record,
    'dependencySnapshotId',
    path,
    { format: 'uuid' },
    false,
  );

  if (record['payload'] === undefined) {
    throw validationError(`${path}.payload is required`, `${path}.payload`);
  }
  const payload = parsePayload(record['payload']);

  const request: CreateDraftRequest = {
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
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry) => entry[1] !== undefined)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  return `{${entries
    .map((entry) => `${JSON.stringify(entry[0])}:${stableStringify(entry[1])}`)
    .join(',')}}`;
}

function requestFingerprint(tenantId: string, request: CreateDraftRequest): string {
  return stableStringify({
    tenantId,
    schemaVersion: request.schemaVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    approvalRef: request.approvalRef,
    dependencySnapshotId: request.dependencySnapshotId,
    payload: request.payload,
  });
}

function requireTenantId(ctx: CommandContext | null | undefined): string {
  const candidate = ctx?.tenantId;
  const tenantId = typeof candidate === 'string' ? candidate.trim() : '';
  if (tenantId === '') {
    throw new MasterItemCommandError(
      'UNAUTHENTICATED',
      'authenticated tenant context is required',
      401,
    );
  }
  return tenantId;
}

function toResponse(receipt: StoredReceipt, replayed: boolean): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      receiptId: receipt.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'draft',
      completedAt: receipt.completedAt,
      replayed,
      affectedObjects: receipt.affectedObjects.map((item) => ({ ...item })),
    },
    result: { ...receipt.result },
  };
}

export interface CreateDraftDeps {
  repo: MasterItemDraftRepo;
  clock: () => Date;
  newId: () => string;
}

export type CreateDraftItemHandler = (
  rawInput: unknown,
  ctx: CommandContext | undefined,
) => HandleResult;

/** service 层：幂等校验 → 目标版本核验 → 落库草稿与回执。 */
export function createCreateDraftItemHandler(
  overrides: Partial<CreateDraftDeps> = {},
): CreateDraftItemHandler {
  const deps: CreateDraftDeps = {
    repo: overrides.repo ?? new InMemoryMasterItemDraftRepo(),
    clock: overrides.clock ?? (() => new Date()),
    newId: overrides.newId ?? (() => randomUUID()),
  };

  return function handleCreateDraftItem(
    rawInput: unknown,
    ctx: CommandContext | undefined,
  ): HandleResult {
    try {
      const tenantId = requireTenantId(ctx);
      const request = parseCreateDraftRequest(rawInput);
      const fingerprint = requestFingerprint(tenantId, request);

      const existing = deps.repo.findReceipt(tenantId, request.idempotencyKey);
      if (existing !== undefined) {
        if (existing.requestFingerprint !== fingerprint) {
          throw new MasterItemCommandError(
            'IDEMPOTENCY_KEY_REUSED',
            'idempotencyKey was already used with a different request payload',
            409,
            { idempotencyKey: request.idempotencyKey },
          );
        }
        return { ok: true, httpStatus: 200, body: toResponse(existing, true) };
      }

      const target = request.payload.target;
      const changeKind: ChangeKind = target === undefined ? 'create' : 'amend';
      if (target !== undefined) {
        const currentVersion = deps.repo.getItemVersion(tenantId, target.id);
        if (currentVersion === undefined) {
          throw new MasterItemCommandError(
            'TARGET_NOT_FOUND',
            `target item ${target.id} does not exist for this tenant`,
            404,
            { itemId: target.id },
          );
        }
        if (currentVersion !== target.expectedVersion) {
          throw new MasterItemCommandError(
            'VERSION_CONFLICT',
            'target.expectedVersion does not match the stored item version',
            409,
            { expectedVersion: target.expectedVersion, currentVersion },
          );
        }
      }

      const completedAt = deps.clock().toISOString();
      const draftId = deps.newId();
      const receiptId = deps.newId();
      const draftVersion = 1;

      const draft: DraftRecord = {
        draftId,
        tenantId,
        draftVersion,
        changeKind,
        itemCode: request.payload.fields.code,
        businessDate: request.businessDate,
        reason: request.reason,
        payload: request.payload,
        createdAt: completedAt,
      };
      if (typeof ctx?.actorId === 'string' && ctx.actorId !== '') {
        draft.createdBy = ctx.actorId;
      }

      const receipt: StoredReceipt = {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt,
        requestFingerprint: fingerprint,
        affectedObjects: [{ objectType: 'master.item.draft', objectId: draftId, version: draftVersion }],
        result: { draftId, draftVersion, changeKind },
      };

      deps.repo.saveDraft(draft);
      deps.repo.saveReceipt(tenantId, receipt);

      return { ok: true, httpStatus: 200, body: toResponse(receipt, false) };
    } catch (error) {
      if (error instanceof MasterItemCommandError) {
        const body: CommandErrorBody = {
          error: {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
        };
        return { ok: false, httpStatus: error.httpStatus, body };
      }
      const message = error instanceof Error ? error.message : 'unknown error';
      return { ok: false, httpStatus: 500, body: { error: { code: 'INTERNAL_ERROR', message } } };
    }
  };
}

export const handleCreateDraftItem: CreateDraftItemHandler = createCreateDraftItemHandler();
