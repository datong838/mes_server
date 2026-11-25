import { randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 契约字面量                                                          */
/* ------------------------------------------------------------------ */

export const COMMAND_CODE = 'master.location.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const DRAFT_OBJECT_TYPE = 'master.location.draft' as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;
const PAYLOAD_KEYS = ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'] as const;
const FIELDS_KEYS = ['warehouseId', 'code', 'name'] as const;
const OBJECT_REF_KEYS = ['id', 'expectedVersion'] as const;

/* ------------------------------------------------------------------ */
/* 错误与公共类型                                                      */
/* ------------------------------------------------------------------ */

export type ErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_CONFLICT' | 'INTERNAL_ERROR';
export type ChangeKind = 'create' | 'amend';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class MasterLocationError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: readonly ValidationIssue[];

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus: number,
    details: readonly ValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'MasterLocationError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface ObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface LocationDraftFields {
  readonly warehouseId: ObjectRef;
  readonly code: string;
  readonly name: string;
}

export interface CreateDraftPayload {
  readonly target?: ObjectRef;
  readonly fields: LocationDraftFields;
  readonly sourceEvidenceRevisionIds: readonly string[];
  readonly policyRevisionId: string;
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
  readonly affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CreateDraftReceipt;
  readonly result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 入参校验（纯函数，schema 已冻结，additionalProperties: false）        */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoExtraKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: 'is not allowed (additionalProperties: false)' });
    }
  }
}

function readString(
  value: unknown,
  path: string,
  min: number,
  max: number,
  issues: ValidationIssue[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (value.length < min || value.length > max) {
    issues.push({ path, message: `length must be between ${min} and ${max}` });
    return undefined;
  }
  return value;
}

function readUuid(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  const raw = readString(value, path, 1, 64, issues);
  if (raw === undefined) {
    return undefined;
  }
  if (!UUID_PATTERN.test(raw)) {
    issues.push({ path, message: 'must be a valid uuid' });
    return undefined;
  }
  return raw;
}

function readPositiveInt(value: unknown, path: string, issues: ValidationIssue[]): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    issues.push({ path, message: 'must be an integer' });
    return undefined;
  }
  if (value < 1) {
    issues.push({ path, message: 'must be >= 1' });
    return undefined;
  }
  return value;
}

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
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

function validateObjectRef(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): ObjectRef | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  assertNoExtraKeys(raw, OBJECT_REF_KEYS, path, issues);
  const id = readUuid(raw.id, `${path}.id`, issues);
  const expectedVersion = readPositiveInt(raw.expectedVersion, `${path}.expectedVersion`, issues);
  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function validateFields(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): LocationDraftFields | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  assertNoExtraKeys(raw, FIELDS_KEYS, path, issues);
  const warehouseId = validateObjectRef(raw.warehouseId, `${path}.warehouseId`, issues);
  const code = readString(raw.code, `${path}.code`, 1, 64, issues);
  const name = readString(raw.name, `${path}.name`, 1, 200, issues);
  if (warehouseId === undefined || code === undefined || name === undefined) {
    return undefined;
  }
  return { warehouseId, code, name };
}

function validateEvidenceIds(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): string[] | undefined {
  if (!Array.isArray(raw)) {
    issues.push({ path, message: 'must be an array' });
    return undefined;
  }
  if (raw.length < 1 || raw.length > 500) {
    issues.push({ path, message: 'must contain between 1 and 500 items' });
    return undefined;
  }
  const ids: string[] = [];
  let valid = true;
  raw.forEach((item: unknown, index: number) => {
    const id = readUuid(item, `${path}[${index}]`, issues);
    if (id === undefined) {
      valid = false;
    } else {
      ids.push(id);
    }
  });
  return valid ? ids : undefined;
}

function validatePayload(
  raw: unknown,
  issues: ValidationIssue[],
): CreateDraftPayload | undefined {
  const path = '$.payload';
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  assertNoExtraKeys(raw, PAYLOAD_KEYS, path, issues);

  const target = raw.target === undefined ? undefined : validateObjectRef(raw.target, `${path}.target`, issues);
  if (raw.target !== undefined && target === undefined) {
    // 详细 issue 已由 validateObjectRef 记录
  }
  const fields = validateFields(raw.fields, `${path}.fields`, issues);
  const sourceEvidenceRevisionIds = validateEvidenceIds(
    raw.sourceEvidenceRevisionIds,
    `${path}.sourceEvidenceRevisionIds`,
    issues,
  );
  const policyRevisionId = readUuid(raw.policyRevisionId, `${path}.policyRevisionId`, issues);

  if (fields === undefined || sourceEvidenceRevisionIds === undefined || policyRevisionId === undefined) {
    return undefined;
  }
  return {
    ...(target === undefined ? {} : { target }),
    fields,
    sourceEvidenceRevisionIds,
    policyRevisionId,
  };
}

export function validateCreateDraftRequest(raw: unknown): CreateDraftRequest {
  if (!isPlainObject(raw)) {
    throw new MasterLocationError('INVALID_ARGUMENT', 'request body must be a JSON object', 400, [
      { path: '$', message: 'must be an object' },
    ]);
  }

  const issues: ValidationIssue[] = [];
  assertNoExtraKeys(raw, REQUEST_KEYS, '$', issues);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readString(raw.idempotencyKey, '$.idempotencyKey', 1, 128, issues);
  const reason = readString(raw.reason, '$.reason', 1, 2000, issues);
  const businessDate = readString(raw.businessDate, '$.businessDate', 10, 10, issues);
  if (businessDate !== undefined && !isCalendarDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: 'must be a valid calendar date (YYYY-MM-DD)' });
  }

  const approvalRef =
    raw.approvalRef === undefined ? undefined : readUuid(raw.approvalRef, '$.approvalRef', issues);
  const dependencySnapshotId =
    raw.dependencySnapshotId === undefined
      ? undefined
      : readUuid(raw.dependencySnapshotId, '$.dependencySnapshotId', issues);

  const payload = validatePayload(raw.payload, issues);

  if (issues.length > 0) {
    throw new MasterLocationError('INVALID_ARGUMENT', 'request validation failed', 400, issues);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey as string,
    businessDate: businessDate as string,
    reason: reason as string,
    ...(approvalRef === undefined ? {} : { approvalRef }),
    ...(dependencySnapshotId === undefined ? {} : { dependencySnapshotId }),
    payload: payload as CreateDraftPayload,
  };
}

/* ------------------------------------------------------------------ */
/* 稳定指纹（幂等比较用）                                              */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

function fingerprintRequest(request: CreateDraftRequest): string {
  return stableStringify({
    schemaVersion: request.schemaVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    approvalRef: request.approvalRef ?? null,
    dependencySnapshotId: request.dependencySnapshotId ?? null,
    payload: request.payload,
  });
}

/* ------------------------------------------------------------------ */
/* repo 层（数据访问）                                                 */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
  readonly businessDate: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly payload: CreateDraftPayload;
  readonly createdAt: string;
}

export interface CommandReceiptRecord {
  readonly receiptId: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly completedAt: string;
  readonly affectedObjects: AffectedObject[];
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
}

export interface MasterLocationDraftRepo {
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<CommandReceiptRecord | undefined>;
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
  save(receipt: CommandReceiptRecord, draft: DraftRecord): Promise<void>;
}

export class InMemoryMasterLocationDraftRepo implements MasterLocationDraftRepo {
  private readonly receipts = new Map<string, CommandReceiptRecord>();
  private readonly drafts = new Map<string, DraftRecord>();

  async findReceiptByIdempotencyKey(idempotencyKey: string): Promise<CommandReceiptRecord | undefined> {
    return this.receipts.get(idempotencyKey);
  }

  async findDraft(draftId: string): Promise<DraftRecord | undefined> {
    return this.drafts.get(draftId);
  }

  async save(receipt: CommandReceiptRecord, draft: DraftRecord): Promise<void> {
    this.drafts.set(draft.draftId, draft);
    this.receipts.set(receipt.idempotencyKey, receipt);
  }
}

/* ------------------------------------------------------------------ */
/* service 层（业务）                                                  */
/* ------------------------------------------------------------------ */

export type Clock = () => Date;
export type IdGenerator = () => string;

export interface MasterLocationCreateDraftOptions {
  readonly repo?: MasterLocationDraftRepo;
  readonly clock?: Clock;
  readonly newId?: IdGenerator;
}

function buildResponse(receipt: CommandReceiptRecord, replayed: boolean): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      receiptId: receipt.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'draft',
      completedAt: receipt.completedAt,
      replayed,
      affectedObjects: receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        version: item.version,
      })),
    },
    result: {
      draftId: receipt.draftId,
      draftVersion: receipt.draftVersion,
      changeKind: receipt.changeKind,
    },
  };
}

export class MasterLocationCreateDraftService {
  private readonly repo: MasterLocationDraftRepo;
  private readonly clock: Clock;
  private readonly newId: IdGenerator;

  constructor(options: MasterLocationCreateDraftOptions = {}) {
    this.repo = options.repo ?? new InMemoryMasterLocationDraftRepo();
    this.clock = options.clock ?? (() => new Date());
    this.newId = options.newId ?? (() => randomUUID());
  }

  async execute(request: CreateDraftRequest): Promise<CreateDraftResponse> {
    const fingerprint = fingerprintRequest(request);

    const existing = await this.repo.findReceiptByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new MasterLocationError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with a different request payload',
          409,
          [{ path: '$.idempotencyKey', message: 'already bound to a different command body' }],
        );
      }
      return buildResponse(existing, true);
    }

    const changeKind: ChangeKind = request.payload.target === undefined ? 'create' : 'amend';
    const draftId = this.newId();
    const receiptId = this.newId();
    const completedAt = this.clock().toISOString();
    const draftVersion = 1;

    const affectedObjects: AffectedObject[] = [
      { objectType: DRAFT_OBJECT_TYPE, objectId: draftId, version: draftVersion },
    ];

    const draft: DraftRecord = {
      draftId,
      draftVersion,
      changeKind,
      businessDate: request.businessDate,
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      payload: request.payload,
      createdAt: completedAt,
    };

    const receipt: CommandReceiptRecord = {
      receiptId,
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      completedAt,
      affectedObjects,
      draftId,
      draftVersion,
      changeKind,
    };

    await this.repo.save(receipt, draft);

    return buildResponse(receipt, false);
  }
}

/* ------------------------------------------------------------------ */
/* handler 层（校验 + 编排 + 错误码出口）                              */
/* ------------------------------------------------------------------ */

function toPublicError(error: unknown): MasterLocationError {
  if (error instanceof MasterLocationError) {
    return error;
  }
  const message = error instanceof Error ? error.message : 'unexpected server error';
  return new MasterLocationError('INTERNAL_ERROR', message, 500);
}

export class MasterLocationCreateDraftHandler {
  private readonly service: MasterLocationCreateDraftService;

  constructor(service: MasterLocationCreateDraftService) {
    this.service = service;
  }

  async handle(raw: unknown): Promise<CreateDraftResponse> {
    try {
      const request = validateCreateDraftRequest(raw);
      return await this.service.execute(request);
    } catch (error) {
      throw toPublicError(error);
    }
  }
}

export function createMasterLocationCreateDraftHandler(
  options: MasterLocationCreateDraftOptions = {},
): MasterLocationCreateDraftHandler {
  return new MasterLocationCreateDraftHandler(new MasterLocationCreateDraftService(options));
}

const defaultHandler = createMasterLocationCreateDraftHandler();

export async function handleMasterLocationCreateDraft(raw: unknown): Promise<CreateDraftResponse> {
  return defaultHandler.handle(raw);
}
