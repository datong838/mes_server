/**
 * quality.openInspection — 正式开启待测检验任务（M-quality / quality）。
 *
 * 分层：
 *  - handler：入参校验（schema 冻结，additionalProperties=false）+ 编排 + 错误码
 *  - service：幂等重放、草稿版本/摘要校验、快照/校验报告/审批身份核验、正式对象落库
 *  - repo：QualityCommandRepo 抽象 + 内存实现（可注入种子数据）
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.openInspection' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const MAX_PAGE_SIZE = 500;

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'CONTENT_DIGEST_MISMATCH'
  | 'DEPENDENCY_SNAPSHOT_NOT_FOUND'
  | 'VALIDATION_REPORT_NOT_FOUND'
  | 'APPROVAL_NOT_FOUND';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  UNSUPPORTED_SCHEMA_VERSION: 400,
  IDEMPOTENCY_KEY_REUSED: 409,
  DRAFT_NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  CONTENT_DIGEST_MISMATCH: 409,
  DEPENDENCY_SNAPSHOT_NOT_FOUND: 409,
  VALIDATION_REPORT_NOT_FOUND: 409,
  APPROVAL_NOT_FOUND: 403,
};

export interface CommandErrorJson {
  code: ErrorCode;
  status: number;
  message: string;
  path?: string;
  details?: Record<string, unknown>;
}

export class CommandError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly path: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, path?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.path = path;
    this.details = details;
  }

  toJSON(): CommandErrorJson {
    const json: CommandErrorJson = { code: this.code, status: this.status, message: this.message };
    if (this.path !== undefined) json.path = this.path;
    if (this.details !== undefined) json.details = this.details;
    return json;
  }
}

/* ------------------------------------------------------------------ */
/* 契约类型（字段与 cloud/contracts/schemas/quality.openInspection.* 一致） */
/* ------------------------------------------------------------------ */

export interface OpenInspectionDraftRef {
  id: string;
  expectedVersion: number;
}

export interface OpenInspectionPayload {
  draft: OpenInspectionDraftRef;
  contentDigest: string;
  dependencySnapshotId: string;
  validationReportId: string;
}

export interface OpenInspectionRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: OpenInspectionPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface Receipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'recorded';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface LineMapping {
  clientLineKey: string;
  formalLineId: string;
  version: number;
}

export interface OpenInspectionResult {
  inspectionId: string;
  state: 'draft';
  sourceDraftId: string;
  lineMappings: LineMapping[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface OpenInspectionResponse {
  status: 'completed';
  receipt: Receipt;
  result: OpenInspectionResult;
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];
const PAYLOAD_KEYS: readonly string[] = ['draft', 'contentDigest', 'dependencySnapshotId', 'validationReportId'];
const DRAFT_KEYS: readonly string[] = ['id', 'expectedVersion'];

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new CommandError('INVALID_ARGUMENT', `${path}.${key} is not allowed by the frozen schema`, `${path}.${key}`);
    }
  }
}

function requireString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new CommandError('INVALID_ARGUMENT', `${path} must be a string`, path);
  }
  if (value.length < minLength || value.length > maxLength) {
    throw new CommandError('INVALID_ARGUMENT', `${path} length must be between ${minLength} and ${maxLength}`, path);
  }
  return value;
}

function requireUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new CommandError('INVALID_ARGUMENT', `${path} must be a UUID string`, path);
  }
  return value;
}

function requireInteger(value: unknown, path: string, minimum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new CommandError('INVALID_ARGUMENT', `${path} must be an integer`, path);
  }
  if (value < minimum) {
    throw new CommandError('INVALID_ARGUMENT', `${path} must be greater than or equal to ${minimum}`, path);
  }
  return value;
}

function requireIsoDate(value: unknown, path: string): string {
  const text = requireString(value, path, 10, 10);
  if (!DATE_PATTERN.test(text)) {
    throw new CommandError('INVALID_ARGUMENT', `${path} must be a calendar date (YYYY-MM-DD)`, path);
  }
  const parts = text.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    throw new CommandError('INVALID_ARGUMENT', `${path} must be a real calendar date (YYYY-MM-DD)`, path);
  }
  return text;
}

function validatePayload(raw: unknown): OpenInspectionPayload {
  if (!isPlainObject(raw)) {
    throw new CommandError('INVALID_ARGUMENT', '$.payload must be an object', '$.payload');
  }
  rejectUnknownKeys(raw, PAYLOAD_KEYS, '$.payload');

  const draftRaw = raw['draft'];
  if (!isPlainObject(draftRaw)) {
    throw new CommandError('INVALID_ARGUMENT', '$.payload.draft must be an object', '$.payload.draft');
  }
  rejectUnknownKeys(draftRaw, DRAFT_KEYS, '$.payload.draft');

  const draftId = requireUuid(draftRaw['id'], '$.payload.draft.id');
  const expectedVersion = requireInteger(draftRaw['expectedVersion'], '$.payload.draft.expectedVersion', 1);

  const contentDigest = requireString(raw['contentDigest'], '$.payload.contentDigest', 64, 64);
  if (!DIGEST_PATTERN.test(contentDigest)) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      '$.payload.contentDigest must be 64 lowercase hexadecimal characters',
      '$.payload.contentDigest',
    );
  }

  return {
    draft: { id: draftId, expectedVersion },
    contentDigest,
    dependencySnapshotId: requireUuid(raw['dependencySnapshotId'], '$.payload.dependencySnapshotId'),
    validationReportId: requireUuid(raw['validationReportId'], '$.payload.validationReportId'),
  };
}

export function validateOpenInspectionRequest(raw: unknown): OpenInspectionRequest {
  if (!isPlainObject(raw)) {
    throw new CommandError('INVALID_ARGUMENT', 'request body must be a JSON object', '$');
  }
  rejectUnknownKeys(raw, REQUEST_KEYS, '$');

  const schemaVersion = raw['schemaVersion'];
  if (schemaVersion === undefined) {
    throw new CommandError('INVALID_ARGUMENT', '$.schemaVersion is required', '$.schemaVersion');
  }
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new CommandError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `$.schemaVersion must equal "${SCHEMA_VERSION}"`,
      '$.schemaVersion',
    );
  }

  const request: OpenInspectionRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: requireString(raw['idempotencyKey'], '$.idempotencyKey', 1, 128),
    businessDate: requireIsoDate(raw['businessDate'], '$.businessDate'),
    reason: requireString(raw['reason'], '$.reason', 1, 2000),
    payload: validatePayload(raw['payload']),
  };

  const approvalRef = raw['approvalRef'];
  if (approvalRef !== undefined) request.approvalRef = requireUuid(approvalRef, '$.approvalRef');

  const dependencySnapshotId = raw['dependencySnapshotId'];
  if (dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = requireUuid(dependencySnapshotId, '$.dependencySnapshotId');
  }

  return request;
}

/* ------------------------------------------------------------------ */
/* 工具：稳定序列化 / 摘要 / 深拷贝 / 游标                              */
/* ------------------------------------------------------------------ */

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(',');
  return `{${body}}`;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface LineCursor {
  inspectionId: string;
  offset: number;
}

export function encodeLineCursor(cursor: LineCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64');
}

export function decodeLineCursor(token: string): LineCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
  } catch {
    throw new CommandError('INVALID_ARGUMENT', 'nextCursor is not a valid mapping cursor', 'nextCursor');
  }
  if (!isPlainObject(parsed)) {
    throw new CommandError('INVALID_ARGUMENT', 'nextCursor is not a valid mapping cursor', 'nextCursor');
  }
  const inspectionId = parsed['inspectionId'];
  const offset = parsed['offset'];
  if (typeof inspectionId !== 'string' || typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    throw new CommandError('INVALID_ARGUMENT', 'nextCursor is not a valid mapping cursor', 'nextCursor');
  }
  return { inspectionId, offset };
}

/* ------------------------------------------------------------------ */
/* repo 抽象 + 内存实现                                                */
/* ------------------------------------------------------------------ */

export interface DraftLine {
  clientLineKey: string;
}

export interface DraftRecord {
  id: string;
  version: number;
  contentDigest: string;
  lines: DraftLine[];
}

export interface InspectionRecord {
  id: string;
  sourceDraftId: string;
  state: 'draft';
  version: number;
  createdAt: string;
  lineMappings: LineMapping[];
}

export interface CreateInspectionInput {
  id: string;
  sourceDraftId: string;
  createdAt: string;
  lineMappings: LineMapping[];
}

export interface StoredReceipt {
  receiptId: string;
  idempotencyKey: string;
  commandCode: typeof COMMAND_CODE;
  requestHash: string;
  response: OpenInspectionResponse;
}

/**
 * 仓储端口。**全部方法异步**：M3 起由 PG 实现，Node 没有同步 IO，
 * 同步签名只能靠 worker 阻塞或内存镜像伪装，两者都会让「落库」变成假象。
 */
export interface QualityCommandRepo {
  getDraft(draftId: string): Promise<DraftRecord | undefined>;
  updateDraftVersion(draftId: string, expectedVersion: number, nextVersion: number): Promise<boolean>;
  hasDependencySnapshot(snapshotId: string): Promise<boolean>;
  hasValidationReport(reportId: string): Promise<boolean>;
  hasApprovalRef(approvalRef: string): Promise<boolean>;
  findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveReceipt(receipt: StoredReceipt): Promise<void>;
  createInspection(input: CreateInspectionInput): Promise<InspectionRecord>;
  getInspection(inspectionId: string): Promise<InspectionRecord | undefined>;
  listInspections(): Promise<InspectionRecord[]>;
}

export interface InMemoryRepoSeed {
  drafts?: DraftRecord[];
  dependencySnapshotIds?: string[];
  validationReportIds?: string[];
  approvalRefs?: string[];
}

function cloneDraft(draft: DraftRecord): DraftRecord {
  return {
    id: draft.id,
    version: draft.version,
    contentDigest: draft.contentDigest,
    lines: draft.lines.map((line) => ({ clientLineKey: line.clientLineKey })),
  };
}

function cloneInspection(record: InspectionRecord): InspectionRecord {
  return {
    id: record.id,
    sourceDraftId: record.sourceDraftId,
    state: record.state,
    version: record.version,
    createdAt: record.createdAt,
    lineMappings: record.lineMappings.map((mapping) => ({ ...mapping })),
  };
}

export function createInMemoryRepo(seed: InMemoryRepoSeed = {}): QualityCommandRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const draft of seed.drafts ?? []) {
    drafts.set(draft.id, cloneDraft(draft));
  }
  const dependencySnapshots = new Set<string>(seed.dependencySnapshotIds ?? []);
  const validationReports = new Set<string>(seed.validationReportIds ?? []);
  const approvals = new Set<string>(seed.approvalRefs ?? []);
  const receipts = new Map<string, StoredReceipt>();
  const inspections = new Map<string, InspectionRecord>();

  return {
    async getDraft(draftId: string): Promise<DraftRecord | undefined> {
      const draft = drafts.get(draftId);
      return draft === undefined ? undefined : cloneDraft(draft);
    },
    async updateDraftVersion(draftId: string, expectedVersion: number, nextVersion: number): Promise<boolean> {
      const draft = drafts.get(draftId);
      if (draft === undefined) return false;
      if (draft.version !== expectedVersion) return false;
      draft.version = nextVersion;
      return true;
    },
    async hasDependencySnapshot(snapshotId: string): Promise<boolean> {
      return dependencySnapshots.has(snapshotId);
    },
    async hasValidationReport(reportId: string): Promise<boolean> {
      return validationReports.has(reportId);
    },
    async hasApprovalRef(approvalRef: string): Promise<boolean> {
      return approvals.has(approvalRef);
    },
    async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
      const stored = receipts.get(idempotencyKey);
      return stored === undefined ? undefined : cloneJson(stored);
    },
    async saveReceipt(receipt: StoredReceipt): Promise<void> {
      receipts.set(receipt.idempotencyKey, cloneJson(receipt));
    },
    async createInspection(input: CreateInspectionInput): Promise<InspectionRecord> {
      const record: InspectionRecord = {
        id: input.id,
        sourceDraftId: input.sourceDraftId,
        state: 'draft',
        version: 1,
        createdAt: input.createdAt,
        lineMappings: input.lineMappings.map((mapping) => ({ ...mapping })),
      };
      inspections.set(record.id, record);
      return cloneInspection(record);
    },
    async getInspection(inspectionId: string): Promise<InspectionRecord | undefined> {
      const record = inspections.get(inspectionId);
      return record === undefined ? undefined : cloneInspection(record);
    },
    async listInspections(): Promise<InspectionRecord[]> {
      return [...inspections.values()].map((record) => cloneInspection(record));
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export interface OpenInspectionHandlerOptions {
  repo: QualityCommandRepo;
  now?: () => Date;
  newId?: () => string;
  pageSize?: number;
}

export type OpenInspectionHandler = (rawBody: unknown) => Promise<OpenInspectionResponse>;

export function createOpenInspectionHandler(options: OpenInspectionHandlerOptions): OpenInspectionHandler {
  const repo = options.repo;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => randomUUID());

  const requestedPageSize = options.pageSize ?? MAX_PAGE_SIZE;
  if (!Number.isInteger(requestedPageSize) || requestedPageSize < 1 || requestedPageSize > MAX_PAGE_SIZE) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      `pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}`,
      'pageSize',
    );
  }
  const pageSize = requestedPageSize;

  return async (rawBody: unknown): Promise<OpenInspectionResponse> => {
    // ---- handler：入参校验（schema 冻结，只读不改） ----
    const request = validateOpenInspectionRequest(rawBody);
    const requestHash = sha256(stableStringify(request));

    // ---- service：幂等重放（同 key 同载荷直接回放原回执） ----
    const stored = await repo.findReceipt(request.idempotencyKey);
    if (stored !== undefined) {
      if (stored.requestHash !== requestHash) {
        throw new CommandError(
          'IDEMPOTENCY_KEY_REUSED',
          `idempotencyKey "${request.idempotencyKey}" is already bound to a different payload`,
          '$.idempotencyKey',
        );
      }
      const replay = cloneJson(stored.response);
      replay.receipt.replayed = true;
      return replay;
    }

    // ---- service：读取并核验草稿 ----
    const draft = await repo.getDraft(request.payload.draft.id);
    if (draft === undefined) {
      throw new CommandError(
        'DRAFT_NOT_FOUND',
        `draft ${request.payload.draft.id} was not found`,
        '$.payload.draft.id',
      );
    }

    const expectedVersion = request.payload.draft.expectedVersion;
    if (draft.version !== expectedVersion) {
      throw new CommandError(
        'VERSION_CONFLICT',
        `draft ${draft.id} is at version ${draft.version}, expected ${expectedVersion}`,
        '$.payload.draft.expectedVersion',
        { expectedVersion, actualVersion: draft.version },
      );
    }

    if (draft.contentDigest !== request.payload.contentDigest) {
      throw new CommandError(
        'CONTENT_DIGEST_MISMATCH',
        `payload.contentDigest does not match the frozen digest of draft ${draft.id}`,
        '$.payload.contentDigest',
        { actualContentDigest: draft.contentDigest },
      );
    }

    if (!(await repo.hasDependencySnapshot(request.payload.dependencySnapshotId))) {
      throw new CommandError(
        'DEPENDENCY_SNAPSHOT_NOT_FOUND',
        `dependency snapshot ${request.payload.dependencySnapshotId} is unknown or expired`,
        '$.payload.dependencySnapshotId',
      );
    }

    if (request.dependencySnapshotId !== undefined && !(await repo.hasDependencySnapshot(request.dependencySnapshotId))) {
      throw new CommandError(
        'DEPENDENCY_SNAPSHOT_NOT_FOUND',
        `dependency snapshot ${request.dependencySnapshotId} is unknown or expired`,
        '$.dependencySnapshotId',
      );
    }

    if (!(await repo.hasValidationReport(request.payload.validationReportId))) {
      throw new CommandError(
        'VALIDATION_REPORT_NOT_FOUND',
        `validation report ${request.payload.validationReportId} is unknown or expired`,
        '$.payload.validationReportId',
      );
    }

    if (request.approvalRef !== undefined && !(await repo.hasApprovalRef(request.approvalRef))) {
      throw new CommandError(
        'APPROVAL_NOT_FOUND',
        `approval ${request.approvalRef} could not be verified by the server`,
        '$.approvalRef',
      );
    }

    // ---- service：提交（草稿版本推进 + 正式对象落库，同一命令内完成） ----
    const completedAt = now().toISOString();
    const nextDraftVersion = draft.version + 1;

    if (!(await repo.updateDraftVersion(draft.id, draft.version, nextDraftVersion))) {
      const actual = (await repo.getDraft(draft.id))?.version ?? null;
      throw new CommandError(
        'VERSION_CONFLICT',
        `draft ${draft.id} was modified concurrently while opening the inspection task`,
        '$.payload.draft.expectedVersion',
        { expectedVersion: draft.version, actualVersion: actual },
      );
    }

    const inspectionId = newId();
    const allMappings: LineMapping[] = draft.lines.map((line) => ({
      clientLineKey: line.clientLineKey,
      formalLineId: newId(),
      version: 1,
    }));

    const inspection = await repo.createInspection({
      id: inspectionId,
      sourceDraftId: draft.id,
      createdAt: completedAt,
      lineMappings: allMappings,
    });

    const hasMore = allMappings.length > pageSize;
    const pageMappings: LineMapping[] = allMappings.slice(0, pageSize).map((mapping) => ({ ...mapping }));

    const result: OpenInspectionResult = {
      inspectionId: inspection.id,
      state: 'draft',
      sourceDraftId: draft.id,
      lineMappings: pageMappings,
      hasMore,
    };
    if (hasMore) {
      result.nextCursor = encodeLineCursor({ inspectionId: inspection.id, offset: pageMappings.length });
    }

    const response: OpenInspectionResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'recorded',
        completedAt,
        replayed: false,
        affectedObjects: [
          { objectType: 'quality.inspection', objectId: inspection.id, version: inspection.version },
          { objectType: 'quality.inspectionDraft', objectId: draft.id, version: nextDraftVersion },
        ],
      },
      result,
    };

    await repo.saveReceipt({
      receiptId: response.receipt.receiptId,
      idempotencyKey: request.idempotencyKey,
      commandCode: COMMAND_CODE,
      requestHash,
      response: cloneJson(response),
    });

    return response;
  };
}

export async function openInspection(
  rawBody: unknown,
  options: OpenInspectionHandlerOptions,
): Promise<OpenInspectionResponse> {
  return createOpenInspectionHandler(options)(rawBody);
}
