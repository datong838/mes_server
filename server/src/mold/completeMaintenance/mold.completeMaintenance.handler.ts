/**
 * mold.completeMaintenance
 *
 * 分层说明（同一文件内实现，职责边界清晰）：
 * - handler：入参校验（JSON Schema 冻结契约的等价校验）+ 编排 + 错误码
 * - service：幂等判定、聚合版本冲突判定、回执与结果构建（纯函数部分）
 * - repo：数据访问接口 + 内存实现（生产可替换为真实持久化实现）
 *
 * 冻结契约：cloud/contracts/schemas/mold.completeMaintenance.request.schema.json /
 *           cloud/contracts/schemas/mold.completeMaintenance.response.schema.json
 * 注意：响应回执中 replayed 被 schema 冻结为 const false，因此幂等重放返回**同一个**
 *      已持久化回执（不新建回执、不再推进聚合版本），而不是构造 replayed=true 的新回执。
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'mold.completeMaintenance' as const;
export const SCHEMA_VERSION = 'u22-mold-maintenance.design.2' as const;

/** int64 上界（十进制字符串，避免使用 number 精度丢失） */
const MAX_INT64_DECIMAL = '9223372036854775807';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export type MaintenanceKind = 'repair' | 'service' | 'clean';

export interface EvidenceDocument {
  readonly schemaRevisionId: string;
  readonly documentRevisionId: string;
  readonly digest: string;
}

export interface EntityRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface SourceEventRef {
  readonly namespace: string;
  readonly key: string;
}

export interface CompleteMaintenancePayload {
  readonly mold: EntityRef;
  readonly request: EntityRef;
  readonly maintenance: EntityRef;
  readonly maintenancePolicyRevisionId?: string | undefined;
  readonly sourceCapture?: EvidenceDocument | undefined;
  readonly sourceSetDigest?: string | undefined;
  readonly sourceEvent?: SourceEventRef | undefined;
  readonly expectedCurrentEventId?: string | undefined;
  readonly actualFinishedAt?: string | undefined;
}

export interface CompleteMaintenanceRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly subjectId: string;
  readonly approvalRef: string;
  readonly authorizationPolicyRevisionId: string;
  readonly approvalDecisionEvidence: EvidenceDocument;
  readonly dependencySnapshotId: string;
  readonly payload: CompleteMaintenancePayload;
}

export interface CompletionReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly completedAt: string;
  readonly replayed: false;
}

export interface CompletedRequestView {
  readonly id: string;
  readonly version: string;
  readonly moldId: string;
  readonly requestState: 'completed';
  readonly maintenanceKind: MaintenanceKind;
  readonly plannedStartAt: string | null;
  readonly plannedFinishAt: string | null;
  readonly requestDocument: EvidenceDocument;
  readonly currentApprovalBindingId: string | null;
}

export interface CompletedExecutionView {
  readonly id: string;
  readonly version: string;
  readonly requestId: string;
  readonly moldId: string;
  readonly status: 'completed';
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface CompleteMaintenanceResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly status: 'completed';
  readonly receipt: CompletionReceipt;
  readonly result: {
    readonly kind: 'maintenance_completed';
    readonly request: CompletedRequestView;
    readonly execution: CompletedExecutionView;
  };
}

/* ------------------------------------------------------------------ */
/* 错误模型                                                            */
/* ------------------------------------------------------------------ */

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type CompleteMaintenanceErrorCode =
  | 'VALIDATION_FAILED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'MOLD_NOT_FOUND'
  | 'ENTITY_MISMATCH'
  | 'VERSION_CONFLICT';

export interface HandlerError {
  readonly code: CompleteMaintenanceErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

/* ------------------------------------------------------------------ */
/* 基础校验工具                                                        */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface StringRule {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
  readonly patternMessage?: string;
}

function readString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  rule: StringRule = {},
): string | undefined {
  const value = source[key];
  if (value === undefined || value === null) {
    issues.push({ path, message: 'is required' });
    return undefined;
  }
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (rule.minLength !== undefined && value.length < rule.minLength) {
    issues.push({ path, message: `must contain at least ${rule.minLength} character(s)` });
    return undefined;
  }
  if (rule.maxLength !== undefined && value.length > rule.maxLength) {
    issues.push({ path, message: `must contain at most ${rule.maxLength} character(s)` });
    return undefined;
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    issues.push({ path, message: rule.patternMessage ?? 'has an invalid format' });
    return undefined;
  }
  return value;
}

function readOptionalString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  rule: StringRule = {},
): string | undefined {
  if (source[key] === undefined) return undefined;
  return readString(source, key, path, issues, rule);
}

function compareDecimalStrings(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function readVersion(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
): string | undefined {
  const value = readString(source, key, path, issues, {
    pattern: VERSION_PATTERN,
    patternMessage: 'must be a positive decimal integer string (no leading zero)',
  });
  if (value === undefined) return undefined;
  if (compareDecimalStrings(value, MAX_INT64_DECIMAL) > 0) {
    issues.push({ path, message: 'must not exceed 9223372036854775807' });
    return undefined;
  }
  return value;
}

function assertNoExtraKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: 'is not an allowed property' });
    }
  }
}

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
  );
}

function parseEntityRef(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): EntityRef | undefined {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const id = readString(raw, 'id', `${path}.id`, issues, {
    pattern: UUID_PATTERN,
    patternMessage: 'must be a uuid',
  });
  const expectedVersion = readVersion(raw, 'expectedVersion', `${path}.expectedVersion`, issues);
  assertNoExtraKeys(raw, ['id', 'expectedVersion'], path, issues);
  if (id === undefined || expectedVersion === undefined) return undefined;
  return { id, expectedVersion };
}

function parseEvidenceDocument(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): EvidenceDocument | undefined {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const schemaRevisionId = readString(raw, 'schemaRevisionId', `${path}.schemaRevisionId`, issues, {
    pattern: UUID_PATTERN,
    patternMessage: 'must be a uuid',
  });
  const documentRevisionId = readString(
    raw,
    'documentRevisionId',
    `${path}.documentRevisionId`,
    issues,
    { pattern: UUID_PATTERN, patternMessage: 'must be a uuid' },
  );
  const digest = readString(raw, 'digest', `${path}.digest`, issues, {
    pattern: SHA256_HEX_PATTERN,
    patternMessage: 'must be a lowercase sha-256 hex digest',
  });
  assertNoExtraKeys(raw, ['schemaRevisionId', 'documentRevisionId', 'digest'], path, issues);
  if (schemaRevisionId === undefined || documentRevisionId === undefined || digest === undefined) {
    return undefined;
  }
  return { schemaRevisionId, documentRevisionId, digest };
}

function parseSourceEvent(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): SourceEventRef | undefined {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const namespace = readString(raw, 'namespace', `${path}.namespace`, issues, {
    minLength: 1,
    maxLength: 64,
  });
  const key = readString(raw, 'key', `${path}.key`, issues, { minLength: 1, maxLength: 128 });
  assertNoExtraKeys(raw, ['namespace', 'key'], path, issues);
  if (namespace === undefined || key === undefined) return undefined;
  return { namespace, key };
}

function parsePayload(
  raw: unknown,
  issues: ValidationIssue[],
): CompleteMaintenancePayload | undefined {
  if (!isRecord(raw)) {
    issues.push({ path: '$.payload', message: 'must be an object' });
    return undefined;
  }

  const mold = parseEntityRef(raw['mold'], '$.payload.mold', issues);
  const requestRef = parseEntityRef(raw['request'], '$.payload.request', issues);
  const maintenance = parseEntityRef(raw['maintenance'], '$.payload.maintenance', issues);

  const maintenancePolicyRevisionId = readOptionalString(
    raw,
    'maintenancePolicyRevisionId',
    '$.payload.maintenancePolicyRevisionId',
    issues,
    { pattern: UUID_PATTERN, patternMessage: 'must be a uuid' },
  );
  const sourceSetDigest = readOptionalString(raw, 'sourceSetDigest', '$.payload.sourceSetDigest', issues, {
    pattern: SHA256_HEX_PATTERN,
    patternMessage: 'must be a lowercase sha-256 hex digest',
  });
  const expectedCurrentEventId = readOptionalString(
    raw,
    'expectedCurrentEventId',
    '$.payload.expectedCurrentEventId',
    issues,
    { pattern: UUID_PATTERN, patternMessage: 'must be a uuid' },
  );
  const actualFinishedAt = readOptionalString(
    raw,
    'actualFinishedAt',
    '$.payload.actualFinishedAt',
    issues,
    { pattern: DATE_TIME_PATTERN, patternMessage: 'must be an RFC 3339 date-time' },
  );

  const rawSourceCapture = raw['sourceCapture'];
  const sourceCapture =
    rawSourceCapture === undefined
      ? undefined
      : parseEvidenceDocument(rawSourceCapture, '$.payload.sourceCapture', issues);

  const rawSourceEvent = raw['sourceEvent'];
  const sourceEvent =
    rawSourceEvent === undefined
      ? undefined
      : parseSourceEvent(rawSourceEvent, '$.payload.sourceEvent', issues);

  if (mold === undefined || requestRef === undefined || maintenance === undefined) return undefined;

  return {
    mold,
    request: requestRef,
    maintenance,
    maintenancePolicyRevisionId,
    sourceCapture,
    sourceSetDigest,
    sourceEvent,
    expectedCurrentEventId,
    actualFinishedAt,
  };
}

function invalidRequest(issues: readonly ValidationIssue[]): HandlerResult<never> {
  return {
    ok: false,
    error: {
      code: 'VALIDATION_FAILED',
      message: 'request body failed schema validation',
      details: { issues },
    },
  };
}

function parseRequest(rawInput: unknown): HandlerResult<CompleteMaintenanceRequest> {
  if (!isRecord(rawInput)) {
    return invalidRequest([{ path: '$', message: 'must be a JSON object' }]);
  }

  const issues: ValidationIssue[] = [];

  if (rawInput['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readString(rawInput, 'idempotencyKey', '$.idempotencyKey', issues, {
    minLength: 1,
    maxLength: 128,
  });
  const businessDate = readString(rawInput, 'businessDate', '$.businessDate', issues, {
    pattern: DATE_PATTERN,
    patternMessage: 'must be an ISO calendar date (YYYY-MM-DD)',
  });
  if (businessDate !== undefined && !isCalendarDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: 'is not a real calendar date' });
  }
  const reason = readString(rawInput, 'reason', '$.reason', issues, { minLength: 1, maxLength: 2000 });
  const subjectId = readString(rawInput, 'subjectId', '$.subjectId', issues, {
    pattern: UUID_PATTERN,
    patternMessage: 'must be a uuid',
  });
  const approvalRef = readString(rawInput, 'approvalRef', '$.approvalRef', issues, {
    pattern: UUID_PATTERN,
    patternMessage: 'must be a uuid',
  });
  const authorizationPolicyRevisionId = readString(
    rawInput,
    'authorizationPolicyRevisionId',
    '$.authorizationPolicyRevisionId',
    issues,
    { pattern: UUID_PATTERN, patternMessage: 'must be a uuid' },
  );
  const approvalDecisionEvidence = parseEvidenceDocument(
    rawInput['approvalDecisionEvidence'],
    '$.approvalDecisionEvidence',
    issues,
  );
  const dependencySnapshotId = readString(
    rawInput,
    'dependencySnapshotId',
    '$.dependencySnapshotId',
    issues,
    { pattern: UUID_PATTERN, patternMessage: 'must be a uuid' },
  );
  const payload = parsePayload(rawInput['payload'], issues);

  if (issues.length > 0) return invalidRequest(issues);

  if (
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    subjectId === undefined ||
    approvalRef === undefined ||
    authorizationPolicyRevisionId === undefined ||
    approvalDecisionEvidence === undefined ||
    dependencySnapshotId === undefined ||
    payload === undefined
  ) {
    // 理论上不可达（issues 为空即全部字段合法），保留兜底以保证类型安全。
    return invalidRequest([{ path: '$', message: 'request body is incomplete' }]);
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      subjectId,
      approvalRef,
      authorizationPolicyRevisionId,
      approvalDecisionEvidence,
      dependencySnapshotId,
      payload,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 摘要与时间工具                                                      */
/* ------------------------------------------------------------------ */

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const members = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  throw new Error(`unsupported value in canonical json: ${typeof value}`);
}

export function digestOfCompletionRequest(request: CompleteMaintenanceRequest): string {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

/** 契约要求 completedAt 形如 2025-03-04T05:06:07.890000Z（6 位微秒） */
export function formatIsoMicros(date: Date): string {
  const iso = date.toISOString();
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/.exec(iso);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw new Error(`unexpected ISO timestamp: ${iso}`);
  }
  return `${match[1]}.${match[2]}000Z`;
}

/** 十进制字符串 +1，避免 JS number 精度问题 */
export function bumpVersion(version: string): string {
  const digits = version.split('');
  let index = digits.length - 1;
  while (index >= 0) {
    const digit = digits[index];
    if (digit === undefined) break;
    if (digit === '9') {
      digits[index] = '0';
      index -= 1;
      continue;
    }
    digits[index] = String(Number(digit) + 1);
    return digits.join('');
  }
  return `1${digits.join('')}`;
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface StoredReceipt {
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly completedAt: string;
  readonly response: CompleteMaintenanceResponse;
}

/** 模具维保聚合的读模型（本命令需要的最小投影） */
export interface MoldAggregateState {
  readonly moldId: string;
  readonly moldVersion: string;
  readonly requestId: string;
  readonly requestVersion: string;
  readonly maintenanceId: string;
  readonly maintenanceVersion: string;
  readonly maintenanceKind: MaintenanceKind;
  readonly plannedStartAt: string | null;
  readonly plannedFinishAt: string | null;
  readonly requestDocument: EvidenceDocument;
  readonly currentApprovalBindingId: string | null;
  readonly executionId: string;
  readonly executionVersion: string;
  readonly executionStartedAt: string;
}

export interface CommitCompletionInput {
  readonly state: MoldAggregateState;
  readonly receipt: StoredReceipt;
}

export interface CompleteMaintenanceRepo {
  findReceipt(idempotencyKey: string): Promise<StoredReceipt | null>;
  loadMold(moldId: string): Promise<MoldAggregateState | null>;
  /** 聚合状态推进 + 回执落库，必须原子（同一事务） */
  commit(input: CommitCompletionInput): Promise<void>;
}

export function createInMemoryRepo(seed: readonly MoldAggregateState[] = []): CompleteMaintenanceRepo {
  const molds = new Map<string, MoldAggregateState>();
  for (const state of seed) molds.set(state.moldId, state);
  const receipts = new Map<string, StoredReceipt>();

  return {
    async findReceipt(idempotencyKey: string): Promise<StoredReceipt | null> {
      return receipts.get(idempotencyKey) ?? null;
    },
    async loadMold(moldId: string): Promise<MoldAggregateState | null> {
      return molds.get(moldId) ?? null;
    },
    async commit(input: CommitCompletionInput): Promise<void> {
      if (receipts.has(input.receipt.idempotencyKey)) {
        throw new Error(`receipt already exists for idempotency key ${input.receipt.idempotencyKey}`);
      }
      molds.set(input.state.moldId, input.state);
      receipts.set(input.receipt.idempotencyKey, input.receipt);
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export interface CompleteMaintenanceDeps {
  readonly repo: CompleteMaintenanceRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

interface VersionConflict {
  readonly path: string;
  readonly expectedVersion: string;
  readonly actualVersion: string;
}

function collectVersionConflicts(
  state: MoldAggregateState,
  payload: CompleteMaintenancePayload,
): VersionConflict[] {
  const checks: ReadonlyArray<readonly [string, string, string]> = [
    ['$.payload.mold.expectedVersion', payload.mold.expectedVersion, state.moldVersion],
    ['$.payload.request.expectedVersion', payload.request.expectedVersion, state.requestVersion],
    ['$.payload.maintenance.expectedVersion', payload.maintenance.expectedVersion, state.maintenanceVersion],
  ];
  const conflicts: VersionConflict[] = [];
  for (const [path, expectedVersion, actualVersion] of checks) {
    if (compareDecimalStrings(expectedVersion, actualVersion) !== 0) {
      conflicts.push({ path, expectedVersion, actualVersion });
    }
  }
  return conflicts;
}

export async function completeMaintenance(
  rawInput: unknown,
  deps: CompleteMaintenanceDeps,
): Promise<HandlerResult<CompleteMaintenanceResponse>> {
  const parsed = parseRequest(rawInput);
  if (!parsed.ok) return parsed;

  const request = parsed.value;
  const now = deps.now ?? ((): Date => new Date());
  const newId: () => string = deps.newId ?? ((): string => randomUUID());
  const requestDigest = digestOfCompletionRequest(request);

  // 1) 幂等闸门：同 key 同摘要 => 重放既有回执；同 key 不同摘要 => 冲突
  const existing = await deps.repo.findReceipt(request.idempotencyKey);
  if (existing !== null) {
    if (existing.requestDigest !== requestDigest) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'idempotencyKey has already been used with a different request payload',
          details: {
            idempotencyKey: request.idempotencyKey,
            storedRequestDigest: existing.requestDigest,
            incomingRequestDigest: requestDigest,
          },
        },
      };
    }
    return { ok: true, value: existing.response };
  }

  // 2) 装载聚合
  const state = await deps.repo.loadMold(request.payload.mold.id);
  if (state === null) {
    return {
      ok: false,
      error: {
        code: 'MOLD_NOT_FOUND',
        message: 'no maintenance request is bound to the supplied mold',
        details: { moldId: request.payload.mold.id },
      },
    };
  }

  // 3) 实体一致性
  if (state.requestId !== request.payload.request.id) {
    return {
      ok: false,
      error: {
        code: 'ENTITY_MISMATCH',
        message: 'payload.request.id does not match the maintenance request bound to the mold',
        details: { expectedRequestId: state.requestId, receivedRequestId: request.payload.request.id },
      },
    };
  }
  if (state.maintenanceId !== request.payload.maintenance.id) {
    return {
      ok: false,
      error: {
        code: 'ENTITY_MISMATCH',
        message: 'payload.maintenance.id does not match the maintenance plan bound to the mold',
        details: {
          expectedMaintenanceId: state.maintenanceId,
          receivedMaintenanceId: request.payload.maintenance.id,
        },
      },
    };
  }

  // 4) 乐观并发控制
  const conflicts = collectVersionConflicts(state, request.payload);
  if (conflicts.length > 0) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'aggregate versions do not match the expected versions supplied by the caller',
        details: { conflicts },
      },
    };
  }

  // 5) 构建结果与回执
  const completedAt = formatIsoMicros(now());
  const finishedAt = request.payload.actualFinishedAt ?? completedAt;

  const nextState: MoldAggregateState = {
    ...state,
    moldVersion: bumpVersion(state.moldVersion),
    requestVersion: bumpVersion(state.requestVersion),
    maintenanceVersion: bumpVersion(state.maintenanceVersion),
    executionVersion: bumpVersion(state.executionVersion),
  };

  const response: CompleteMaintenanceResponse = {
    schemaVersion: SCHEMA_VERSION,
    status: 'completed',
    receipt: {
      receiptId: newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      completedAt,
      replayed: false,
    },
    result: {
      kind: 'maintenance_completed',
      request: {
        id: state.requestId,
        version: nextState.requestVersion,
        moldId: state.moldId,
        requestState: 'completed',
        maintenanceKind: state.maintenanceKind,
        plannedStartAt: state.plannedStartAt,
        plannedFinishAt: state.plannedFinishAt,
        requestDocument: state.requestDocument,
        currentApprovalBindingId: state.currentApprovalBindingId,
      },
      execution: {
        id: state.executionId,
        version: nextState.executionVersion,
        requestId: state.requestId,
        moldId: state.moldId,
        status: 'completed',
        startedAt: state.executionStartedAt,
        finishedAt,
      },
    },
  };

  // 6) 原子提交：聚合推进 + 回执落库
  await deps.repo.commit({
    state: nextState,
    receipt: {
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      completedAt,
      response,
    },
  });

  return { ok: true, value: response };
}
