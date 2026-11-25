import { createHash, randomUUID } from 'node:crypto';

/** 命令码（契约常量） */
export const COMMAND_CODE = 'quality.registerNonconformance' as const;
export type CommandCode = typeof COMMAND_CODE;

/** 契约版本 */
export const SCHEMA_VERSION = 'u21-core.1' as const;
export type SchemaVersion = typeof SCHEMA_VERSION;

/** 单次回执最多返回的受影响对象/行映射数量（契约 maxItems = 500） */
export const PAGE_SIZE = 500;

/** 领域错误码 */
export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DRAFT_ALREADY_REGISTERED'
  | 'APPROVAL_NOT_VERIFIED';

export interface Issue {
  path: string;
  message: string;
}

export interface HandlerError {
  code: ErrorCode;
  message: string;
  issues?: Issue[];
}

export type HandlerResult =
  | { ok: true; httpStatus: 200 | 201; body: RegisterNonconformanceResponse }
  | { ok: false; httpStatus: 400 | 404 | 409 | 422; error: HandlerError };

/* ------------------------------------------------------------------ */
/* 契约类型（严格对齐 cloud/contracts/schemas/...request/response）    */
/* ------------------------------------------------------------------ */

export interface DraftRef {
  id: string;
  expectedVersion: number;
}

export interface RegisterNonconformancePayload {
  draft: DraftRef;
  contentDigest: string;
  dependencySnapshotId: string;
  validationReportId: string;
}

export interface RegisterNonconformanceRequest {
  schemaVersion: SchemaVersion;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: RegisterNonconformancePayload;
}

export interface LineMapping {
  clientLineKey: string;
  formalLineId: string;
  version: number;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface NonconformanceResult {
  nonconformanceId: string;
  state: 'open';
  sourceDraftId: string;
  lineMappings: LineMapping[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface Receipt {
  receiptId: string;
  commandCode: CommandCode;
  idempotencyKey: string;
  resultKind: 'recorded';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface RegisterNonconformanceResponse {
  status: 'completed';
  receipt: Receipt;
  result: NonconformanceResult;
}

/* ------------------------------------------------------------------ */
/* 领域记录 + 数据访问端口（repo 层接口）                              */
/* ------------------------------------------------------------------ */

export interface DraftLine {
  clientLineKey: string;
}

export interface DraftRecord {
  id: string;
  version: number;
  lines: DraftLine[];
}

export interface NonconformanceRecord {
  nonconformanceId: string;
  state: 'open';
  sourceDraftId: string;
  version: number;
  lineMappings: LineMapping[];
  hasMore: boolean;
  nextCursor?: string;
  businessDate: string;
  reason: string;
  contentDigest: string;
  dependencySnapshotId: string;
  validationReportId: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface StoredReceipt {
  receiptId: string;
  commandCode: CommandCode;
  idempotencyKey: string;
  resultKind: 'recorded';
  completedAt: string;
  affectedObjects: AffectedObject[];
  result: NonconformanceResult;
  requestFingerprint: string;
}

export interface QualityStore {
  getDraft(draftId: string): DraftRecord | undefined;
  isApprovalRefVerified(approvalRef: string): boolean;
  findReceiptByIdempotencyKey(idempotencyKey: string): StoredReceipt | undefined;
  saveReceipt(receipt: StoredReceipt): void;
  findNonconformanceByDraftId(draftId: string): NonconformanceRecord | undefined;
  insertNonconformance(record: NonconformanceRecord): void;
  nextId(): string;
  now(): string;
}

/* ------------------------------------------------------------------ */
/* 内存实现（repo）                                                    */
/* ------------------------------------------------------------------ */

export interface InMemoryQualityStoreOptions {
  drafts?: DraftRecord[];
  verifiedApprovalRefs?: string[];
}

const CLOCK_BASE_MS = Date.UTC(2024, 4, 6, 8, 0, 0, 0);

export class InMemoryQualityStore implements QualityStore {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly approvalRefs = new Set<string>();
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly nonconformances: NonconformanceRecord[] = [];
  private clockTick = 0;

  constructor(options: InMemoryQualityStoreOptions = {}) {
    for (const draft of options.drafts ?? []) {
      this.drafts.set(draft.id, { id: draft.id, version: draft.version, lines: draft.lines.map((l) => ({ ...l })) });
    }
    for (const ref of options.verifiedApprovalRefs ?? []) {
      this.approvalRefs.add(ref);
    }
  }

  getDraft(draftId: string): DraftRecord | undefined {
    const found = this.drafts.get(draftId);
    if (!found) return undefined;
    return { id: found.id, version: found.version, lines: found.lines.map((l) => ({ ...l })) };
  }

  isApprovalRefVerified(approvalRef: string): boolean {
    return this.approvalRefs.has(approvalRef);
  }

  findReceiptByIdempotencyKey(idempotencyKey: string): StoredReceipt | undefined {
    return this.receipts.get(idempotencyKey);
  }

  saveReceipt(receipt: StoredReceipt): void {
    this.receipts.set(receipt.idempotencyKey, cloneReceipt(receipt));
  }

  findNonconformanceByDraftId(draftId: string): NonconformanceRecord | undefined {
    return this.nonconformances.find((record) => record.sourceDraftId === draftId);
  }

  insertNonconformance(record: NonconformanceRecord): void {
    this.nonconformances.push(record);
  }

  nextId(): string {
    return randomUUID();
  }

  now(): string {
    this.clockTick += 1;
    return new Date(CLOCK_BASE_MS + this.clockTick * 1000).toISOString();
  }

  /** 仅测试/运维观测用，不属于 handler 端口 */
  countNonconformances(): number {
    return this.nonconformances.length;
  }
}

function cloneReceipt(receipt: StoredReceipt): StoredReceipt {
  const clone: StoredReceipt = {
    receiptId: receipt.receiptId,
    commandCode: receipt.commandCode,
    idempotencyKey: receipt.idempotencyKey,
    resultKind: receipt.resultKind,
    completedAt: receipt.completedAt,
    affectedObjects: receipt.affectedObjects.map((o) => ({ ...o })),
    result: {
      nonconformanceId: receipt.result.nonconformanceId,
      state: receipt.result.state,
      sourceDraftId: receipt.result.sourceDraftId,
      lineMappings: receipt.result.lineMappings.map((m) => ({ ...m })),
      hasMore: receipt.result.hasMore,
    },
    requestFingerprint: receipt.requestFingerprint,
  };
  if (receipt.result.nextCursor !== undefined) clone.result.nextCursor = receipt.result.nextCursor;
  return clone;
}

/* ------------------------------------------------------------------ */
/* 入参校验（handler 层）                                              */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);
const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'draft',
  'contentDigest',
  'dependencySnapshotId',
  'validationReportId',
]);
const DRAFT_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day
  );
}

type ValidationOutcome =
  | { ok: true; value: RegisterNonconformanceRequest }
  | { ok: false; issues: Issue[] };

export function validateRequest(input: unknown): ValidationOutcome {
  const issues: Issue[] = [];

  if (!isPlainObject(input)) {
    return { ok: false, issues: [{ path: '', message: '请求体必须是 JSON 对象' }] };
  }

  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      issues.push({ path: key, message: '不支持的字段（additionalProperties: false）' });
    }
  }

  if (input.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: 'schemaVersion', message: `必须等于 ${SCHEMA_VERSION}` });
  }
  if (!isBoundedString(input.idempotencyKey, 1, 128)) {
    issues.push({ path: 'idempotencyKey', message: '必须为长度 1..128 的字符串' });
  }
  if (!isIsoDate(input.businessDate)) {
    issues.push({ path: 'businessDate', message: '必须为合法日期（YYYY-MM-DD）' });
  }
  if (!isBoundedString(input.reason, 1, 2000)) {
    issues.push({ path: 'reason', message: '必须为长度 1..2000 的字符串' });
  }
  if (input.approvalRef !== undefined && !isUuid(input.approvalRef)) {
    issues.push({ path: 'approvalRef', message: '必须为 uuid' });
  }
  if (input.dependencySnapshotId !== undefined && !isUuid(input.dependencySnapshotId)) {
    issues.push({ path: 'dependencySnapshotId', message: '必须为 uuid' });
  }

  const payload = input.payload;
  if (!isPlainObject(payload)) {
    issues.push({ path: 'payload', message: '必须是对象且必填' });
    return finish(issues, input);
  }

  for (const key of Object.keys(payload)) {
    if (!PAYLOAD_KEYS.has(key)) {
      issues.push({ path: `payload.${key}`, message: '不支持的字段（additionalProperties: false）' });
    }
  }

  const draft = payload.draft;
  if (!isPlainObject(draft)) {
    issues.push({ path: 'payload.draft', message: '必须是对象且必填' });
  } else {
    for (const key of Object.keys(draft)) {
      if (!DRAFT_KEYS.has(key)) {
        issues.push({ path: `payload.draft.${key}`, message: '不支持的字段（additionalProperties: false）' });
      }
    }
    if (!isUuid(draft.id)) {
      issues.push({ path: 'payload.draft.id', message: '必须为 uuid' });
    }
    const expectedVersion = draft.expectedVersion;
    if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
      issues.push({ path: 'payload.draft.expectedVersion', message: '必须为 >= 1 的整数' });
    }
  }

  if (typeof payload.contentDigest !== 'string' || !DIGEST_RE.test(payload.contentDigest)) {
    issues.push({ path: 'payload.contentDigest', message: '必须为 64 位小写十六进制摘要' });
  }
  if (!isUuid(payload.dependencySnapshotId)) {
    issues.push({ path: 'payload.dependencySnapshotId', message: '必须为 uuid' });
  }
  if (!isUuid(payload.validationReportId)) {
    issues.push({ path: 'payload.validationReportId', message: '必须为 uuid' });
  }
  if (
    typeof input.dependencySnapshotId === 'string' &&
    typeof payload.dependencySnapshotId === 'string' &&
    input.dependencySnapshotId !== payload.dependencySnapshotId
  ) {
    issues.push({
      path: 'dependencySnapshotId',
      message: '与 payload.dependencySnapshotId 不一致',
    });
  }

  return finish(issues, input);
}

function finish(issues: Issue[], input: Record<string, unknown>): ValidationOutcome {
  if (issues.length > 0) return { ok: false, issues };
  const payload = input.payload as Record<string, unknown>;
  const draft = payload.draft as Record<string, unknown>;
  const value: RegisterNonconformanceRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: input.idempotencyKey as string,
    businessDate: input.businessDate as string,
    reason: input.reason as string,
    payload: {
      draft: { id: draft.id as string, expectedVersion: draft.expectedVersion as number },
      contentDigest: payload.contentDigest as string,
      dependencySnapshotId: payload.dependencySnapshotId as string,
      validationReportId: payload.validationReportId as string,
    },
  };
  if (typeof input.approvalRef === 'string') value.approvalRef = input.approvalRef;
  if (typeof input.dependencySnapshotId === 'string') value.dependencySnapshotId = input.dependencySnapshotId;
  return { ok: true, value };
}

/* ------------------------------------------------------------------ */
/* 幂等指纹 + 响应装配                                                 */
/* ------------------------------------------------------------------ */

export function requestFingerprint(request: RegisterNonconformanceRequest): string {
  const canonical = JSON.stringify({
    schemaVersion: request.schemaVersion,
    idempotencyKey: request.idempotencyKey,
    businessDate: request.businessDate,
    reason: request.reason,
    approvalRef: request.approvalRef ?? null,
    dependencySnapshotId: request.dependencySnapshotId ?? null,
    payload: {
      draft: { id: request.payload.draft.id, expectedVersion: request.payload.draft.expectedVersion },
      contentDigest: request.payload.contentDigest,
      dependencySnapshotId: request.payload.dependencySnapshotId,
      validationReportId: request.payload.validationReportId,
    },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function buildResponse(stored: StoredReceipt, replayed: boolean): RegisterNonconformanceResponse {
  const result: NonconformanceResult = {
    nonconformanceId: stored.result.nonconformanceId,
    state: 'open',
    sourceDraftId: stored.result.sourceDraftId,
    lineMappings: stored.result.lineMappings.map((mapping) => ({ ...mapping })),
    hasMore: stored.result.hasMore,
  };
  if (stored.result.nextCursor !== undefined) result.nextCursor = stored.result.nextCursor;
  return {
    status: 'completed',
    receipt: {
      receiptId: stored.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: stored.idempotencyKey,
      resultKind: 'recorded',
      completedAt: stored.completedAt,
      replayed,
      affectedObjects: stored.affectedObjects.map((object) => ({ ...object })),
    },
    result,
  };
}

/* ------------------------------------------------------------------ */
/* 主入口：handler（校验 → 幂等 → 业务编排 → 持久化）                  */
/* ------------------------------------------------------------------ */

export async function registerNonconformance(
  input: unknown,
  store: QualityStore,
): Promise<HandlerResult> {
  // 1) 入参校验
  const validation = validateRequest(input);
  if (!validation.ok) {
    return {
      ok: false,
      httpStatus: 400,
      error: { code: 'INVALID_ARGUMENT', message: '请求参数不合法', issues: validation.issues },
    };
  }
  const request = validation.value;
  const fingerprint = requestFingerprint(request);

  // 2) 幂等重放 / 冲突
  const existingReceipt = store.findReceiptByIdempotencyKey(request.idempotencyKey);
  if (existingReceipt) {
    if (existingReceipt.requestFingerprint !== fingerprint) {
      return {
        ok: false,
        httpStatus: 409,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: '同一幂等键已用于不同内容的提交',
        },
      };
    }
    return { ok: true, httpStatus: 200, body: buildResponse(existingReceipt, true) };
  }

  // 3) 草稿存在性与版本校验
  const draftId = request.payload.draft.id;
  const draft = store.getDraft(draftId);
  if (!draft) {
    return {
      ok: false,
      httpStatus: 404,
      error: { code: 'DRAFT_NOT_FOUND', message: `草稿不存在: ${draftId}` },
    };
  }
  if (draft.version !== request.payload.draft.expectedVersion) {
    return {
      ok: false,
      httpStatus: 409,
      error: {
        code: 'VERSION_CONFLICT',
        message: `草稿版本已变化，当前版本 ${draft.version}，请求版本 ${request.payload.draft.expectedVersion}`,
      },
    };
  }

  // 4) 批准身份核验（服务端）
  if (request.approvalRef !== undefined && !store.isApprovalRefVerified(request.approvalRef)) {
    return {
      ok: false,
      httpStatus: 422,
      error: { code: 'APPROVAL_NOT_VERIFIED', message: 'approvalRef 未通过服务端核验' },
    };
  }

  // 5) 同一草稿不允许重复登记
  if (store.findNonconformanceByDraftId(draftId)) {
    return {
      ok: false,
      httpStatus: 409,
      error: { code: 'DRAFT_ALREADY_REGISTERED', message: `草稿已登记不符合来源: ${draftId}` },
    };
  }

  // 6) 生成正式身份 + 行映射（分页上限 500）
  const completedAt = store.now();
  const nonconformanceId = store.nextId();
  const visibleLines = draft.lines.slice(0, PAGE_SIZE);
  const lineMappings: LineMapping[] = visibleLines.map((line) => ({
    clientLineKey: line.clientLineKey,
    formalLineId: store.nextId(),
    version: 1,
  }));
  const hasMore = draft.lines.length > PAGE_SIZE;

  const result: NonconformanceResult = {
    nonconformanceId,
    state: 'open',
    sourceDraftId: draftId,
    lineMappings,
    hasMore,
  };
  if (hasMore) result.nextCursor = `offset:${PAGE_SIZE}`;

  const record: NonconformanceRecord = {
    nonconformanceId,
    state: 'open',
    sourceDraftId: draftId,
    version: 1,
    lineMappings,
    hasMore,
    businessDate: request.businessDate,
    reason: request.reason,
    contentDigest: request.payload.contentDigest,
    dependencySnapshotId: request.payload.dependencySnapshotId,
    validationReportId: request.payload.validationReportId,
    idempotencyKey: request.idempotencyKey,
    createdAt: completedAt,
  };
  if (hasMore) record.nextCursor = `offset:${PAGE_SIZE}`;

  const affectedObjects: AffectedObject[] = [
    { objectType: 'QualityNonconformance', objectId: nonconformanceId, version: 1 },
    ...lineMappings.map((mapping) => ({
      objectType: 'QualityNonconformanceLine',
      objectId: mapping.formalLineId,
      version: mapping.version,
    })),
  ].slice(0, PAGE_SIZE);

  const stored: StoredReceipt = {
    receiptId: store.nextId(),
    commandCode: COMMAND_CODE,
    idempotencyKey: request.idempotencyKey,
    resultKind: 'recorded',
    completedAt,
    affectedObjects,
    result,
    requestFingerprint: fingerprint,
  };

  store.insertNonconformance(record);
  store.saveReceipt(stored);

  return { ok: true, httpStatus: 201, body: buildResponse(stored, false) };
}

export default registerNonconformance;
