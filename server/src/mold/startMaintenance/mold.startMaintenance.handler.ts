import { createHash, randomUUID } from 'node:crypto';

/** 冻结契约版本（只读，来自 cloud/contracts/schemas/mold.startMaintenance.*.schema.json）。 */
export const SCHEMA_VERSION = 'u22-mold-maintenance.design.2' as const;
export const COMMAND_CODE = 'mold.startMaintenance' as const;
export const MAINTENANCE_KINDS = ['repair', 'service', 'clean'] as const;
export type MaintenanceKind = (typeof MAINTENANCE_KINDS)[number];

const MAX_INT64 = 9223372036854775807n;
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const TIMESTAMP_MICROS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/* ------------------------------------------------------------------ */
/* 契约视图类型（与 response.schema.json 对齐）                        */
/* ------------------------------------------------------------------ */

export interface EvidenceView {
  readonly schemaRevisionId: string;
  readonly documentRevisionId: string;
  readonly digest: string;
}

export interface MaintenanceRequestView {
  readonly id: string;
  readonly version: string;
  readonly moldId: string;
  readonly requestState: 'started';
  readonly maintenanceKind: MaintenanceKind;
  readonly plannedStartAt: string | null;
  readonly plannedFinishAt: string | null;
  readonly requestDocument: EvidenceView;
  readonly currentApprovalBindingId: string | null;
}

export interface MaintenanceExecutionView {
  readonly id: string;
  readonly version: string;
  readonly requestId: string;
  readonly moldId: string;
  readonly status: 'open';
  readonly startedAt: string;
  readonly finishedAt: null;
  readonly currentEventId: string;
  readonly currentEventKind: string;
}

export interface ReceiptView {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly completedAt: string;
  readonly replayed: false;
}

export interface StartMaintenanceResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly status: 'completed';
  readonly receipt: ReceiptView;
  readonly result: {
    readonly kind: 'maintenance_started';
    readonly request: MaintenanceRequestView;
    readonly execution: MaintenanceExecutionView;
  };
}

/* ------------------------------------------------------------------ */
/* 错误码                                                              */
/* ------------------------------------------------------------------ */

export type CommandErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'VERSION_CONFLICT'
  | 'MOLD_IN_MAINTENANCE'
  | 'REQUEST_ALREADY_EXISTS';

export interface CommandError {
  readonly code: CommandErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type CommandResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CommandError };

export class ValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path} ${message}`);
    this.name = 'ValidationError';
    this.path = path;
  }
}

/* ------------------------------------------------------------------ */
/* repo 层（内存实现，可注入替换）                                     */
/* ------------------------------------------------------------------ */

export interface StoredReceipt {
  readonly requestDigest: string;
  readonly response: StartMaintenanceResponse;
}

export interface MoldMaintenanceStore {
  findReceipt(idempotencyKey: string): StoredReceipt | undefined;
  putReceipt(idempotencyKey: string, receipt: StoredReceipt): void;
  getMoldVersion(moldId: string): string | undefined;
  putMoldVersion(moldId: string, version: string): void;
  getRequest(requestId: string): MaintenanceRequestView | undefined;
  putRequest(view: MaintenanceRequestView): void;
  getOpenExecutionByMold(moldId: string): MaintenanceExecutionView | undefined;
  putExecution(view: MaintenanceExecutionView): void;
}

export class InMemoryMoldMaintenanceStore implements MoldMaintenanceStore {
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly moldVersions = new Map<string, string>();
  private readonly requests = new Map<string, MaintenanceRequestView>();
  private readonly executions = new Map<string, MaintenanceExecutionView>();
  private readonly openExecutionByMold = new Map<string, MaintenanceExecutionView>();

  findReceipt(idempotencyKey: string): StoredReceipt | undefined {
    return this.receipts.get(idempotencyKey);
  }

  putReceipt(idempotencyKey: string, receipt: StoredReceipt): void {
    this.receipts.set(idempotencyKey, receipt);
  }

  getMoldVersion(moldId: string): string | undefined {
    return this.moldVersions.get(moldId);
  }

  putMoldVersion(moldId: string, version: string): void {
    this.moldVersions.set(moldId, version);
  }

  getRequest(requestId: string): MaintenanceRequestView | undefined {
    return this.requests.get(requestId);
  }

  putRequest(view: MaintenanceRequestView): void {
    this.requests.set(view.id, view);
  }

  getOpenExecutionByMold(moldId: string): MaintenanceExecutionView | undefined {
    return this.openExecutionByMold.get(moldId);
  }

  putExecution(view: MaintenanceExecutionView): void {
    this.executions.set(view.id, view);
    this.openExecutionByMold.set(view.moldId, view);
  }
}

export function createInMemoryMoldMaintenanceStore(): InMemoryMoldMaintenanceStore {
  return new InMemoryMoldMaintenanceStore();
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 稳定的（键排序）JSON 序列化，用于计算 requestDigest。 */
function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${entries.join(',')}}`;
}

/** receipt.completedAt 必须为 6 位小数秒的 UTC 时间戳。 */
export function formatTimestampMicros(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError('invalid Date passed to formatTimestampMicros');
  }
  const iso = date.toISOString();
  const formatted = iso.replace(/\.(\d{3})Z$/, (_match, millis: string) => `.${millis}000Z`);
  if (!TIMESTAMP_MICROS_PATTERN.test(formatted)) {
    throw new Error(`unable to format timestamp as microseconds UTC: ${formatted}`);
  }
  return formatted;
}

function incrementVersion(version: string): string | null {
  const next = BigInt(version) + 1n;
  if (next > MAX_INT64) return null;
  return next.toString();
}

/* ------------------------------------------------------------------ */
/* 输入校验                                                            */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new ValidationError(path, 'must be an object');
  return value;
}

function requireString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') throw new ValidationError(path, 'must be a string');
  if (value.length < minLength || value.length > maxLength) {
    throw new ValidationError(path, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function requirePattern(value: unknown, path: string, pattern: RegExp, description: string): string {
  if (typeof value !== 'string') throw new ValidationError(path, 'must be a string');
  if (!pattern.test(value)) throw new ValidationError(path, `must match ${description}`);
  return value;
}

function requireUuid(value: unknown, path: string): string {
  return requirePattern(value, path, UUID_PATTERN, 'uuid format');
}

function optionalUuid(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  return requireUuid(value, path);
}

function requireDigest(value: unknown, path: string): string {
  return requirePattern(value, path, DIGEST_PATTERN, '64 lowercase hex characters');
}

function optionalDigest(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  return requireDigest(value, path);
}

function requireVersion(value: unknown, path: string): string {
  const version = requirePattern(value, path, VERSION_PATTERN, 'a positive decimal integer string (no leading zero)');
  if (BigInt(version) > MAX_INT64) {
    throw new ValidationError(path, 'must be <= 9223372036854775807');
  }
  return version;
}

function requireDate(value: unknown, path: string): string {
  const text = requirePattern(value, path, DATE_PATTERN, 'date format YYYY-MM-DD');
  const timestamp = Date.parse(`${text}T00:00:00.000Z`);
  if (Number.isNaN(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== text) {
    throw new ValidationError(path, 'must be a valid calendar date');
  }
  return text;
}

function requireDateTime(value: unknown, path: string): string {
  const text = requirePattern(value, path, DATE_TIME_PATTERN, 'RFC3339 date-time with explicit offset');
  if (Number.isNaN(Date.parse(text))) throw new ValidationError(path, 'must be a valid date-time');
  return text;
}

function optionalDateTime(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  return requireDateTime(value, path);
}

function requireEvidence(value: unknown, path: string): EvidenceView {
  const record = requireObject(value, path);
  return {
    schemaRevisionId: requireUuid(record['schemaRevisionId'], `${path}.schemaRevisionId`),
    documentRevisionId: requireUuid(record['documentRevisionId'], `${path}.documentRevisionId`),
    digest: requireDigest(record['digest'], `${path}.digest`),
  };
}

function optionalEvidence(value: unknown, path: string): EvidenceView | null {
  if (value === undefined || value === null) return null;
  return requireEvidence(value, path);
}

function optionalSourceEvent(value: unknown, path: string): { namespace: string; key: string } | null {
  if (value === undefined || value === null) return null;
  const record = requireObject(value, path);
  return {
    namespace: requireString(record['namespace'], `${path}.namespace`, 1, 64),
    key: requireString(record['key'], `${path}.key`, 1, 128),
  };
}

function optionalMaintenanceKind(value: unknown, path: string): MaintenanceKind {
  if (value === undefined || value === null) return 'service';
  if (typeof value !== 'string' || !(MAINTENANCE_KINDS as readonly string[]).includes(value)) {
    throw new ValidationError(path, `must be one of ${MAINTENANCE_KINDS.join(', ')}`);
  }
  return value as MaintenanceKind;
}

/* ------------------------------------------------------------------ */
/* 入参解析                                                            */
/* ------------------------------------------------------------------ */

interface ParsedPayload {
  readonly moldId: string;
  readonly moldExpectedVersion: string;
  readonly requestId: string;
  readonly requestExpectedVersion: string;
  readonly maintenanceKind: MaintenanceKind;
  readonly maintenancePolicyRevisionId: string | null;
  readonly planApprovalBindingId: string | null;
  readonly actualStartedAt: string | null;
  readonly plannedStartAt: string | null;
  readonly plannedFinishAt: string | null;
  readonly sourceSetDigest: string | null;
  readonly sourceEvent: { namespace: string; key: string } | null;
  readonly sourceCapture: EvidenceView | null;
  readonly executionEvidence: EvidenceView | null;
  readonly requestDocument: EvidenceView;
}

export interface ParsedRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly subjectId: string;
  readonly approvalRef: string | null;
  readonly authorizationPolicyRevisionId: string | null;
  readonly approvalDecisionEvidence: EvidenceView | null;
  readonly dependencySnapshotId: string | null;
  readonly payload: ParsedPayload;
}

function parsePayload(raw: unknown, fallbackEvidence: EvidenceView | null): ParsedPayload {
  const payload = requireObject(raw, '$.payload');

  const mold = requireObject(payload['mold'], '$.payload.mold');
  const moldId = requireUuid(mold['id'], '$.payload.mold.id');
  const moldExpectedVersion = requireVersion(mold['expectedVersion'], '$.payload.mold.expectedVersion');

  const request = requireObject(payload['request'], '$.payload.request');
  const requestId = requireUuid(request['id'], '$.payload.request.id');
  const requestExpectedVersion = requireVersion(request['expectedVersion'], '$.payload.request.expectedVersion');

  const sourceCapture = optionalEvidence(payload['sourceCapture'], '$.payload.sourceCapture');
  const executionEvidence = optionalEvidence(payload['executionEvidence'], '$.payload.executionEvidence');

  const requestDocument = sourceCapture ?? fallbackEvidence ?? executionEvidence;
  if (requestDocument === null) {
    throw new ValidationError(
      '$.payload.sourceCapture',
      'is required: provide payload.sourceCapture, approvalDecisionEvidence or payload.executionEvidence',
    );
  }

  return {
    moldId,
    moldExpectedVersion,
    requestId,
    requestExpectedVersion,
    maintenanceKind: optionalMaintenanceKind(payload['maintenanceKind'], '$.payload.maintenanceKind'),
    maintenancePolicyRevisionId: optionalUuid(
      payload['maintenancePolicyRevisionId'],
      '$.payload.maintenancePolicyRevisionId',
    ),
    planApprovalBindingId: optionalUuid(payload['planApprovalBindingId'], '$.payload.planApprovalBindingId'),
    actualStartedAt: optionalDateTime(payload['actualStartedAt'], '$.payload.actualStartedAt'),
    plannedStartAt: optionalDateTime(payload['plannedStartAt'], '$.payload.plannedStartAt'),
    plannedFinishAt: optionalDateTime(payload['plannedFinishAt'], '$.payload.plannedFinishAt'),
    sourceSetDigest: optionalDigest(payload['sourceSetDigest'], '$.payload.sourceSetDigest'),
    sourceEvent: optionalSourceEvent(payload['sourceEvent'], '$.payload.sourceEvent'),
    sourceCapture,
    executionEvidence,
    requestDocument,
  };
}

/** handler 入参校验：失败抛 ValidationError（由 handler 转成 INVALID_REQUEST）。 */
export function parseStartMaintenanceRequest(raw: unknown): ParsedRequest {
  const root = requireObject(raw, '$');

  if (root['schemaVersion'] !== SCHEMA_VERSION) {
    throw new ValidationError('$.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(root['idempotencyKey'], '$.idempotencyKey', 1, 128);
  const businessDate = requireDate(root['businessDate'], '$.businessDate');
  const reason = requireString(root['reason'], '$.reason', 1, 2000);
  const subjectId = requireUuid(root['subjectId'], '$.subjectId');
  const approvalRef = optionalUuid(root['approvalRef'], '$.approvalRef');
  const authorizationPolicyRevisionId = optionalUuid(
    root['authorizationPolicyRevisionId'],
    '$.authorizationPolicyRevisionId',
  );
  const approvalDecisionEvidence = optionalEvidence(
    root['approvalDecisionEvidence'],
    '$.approvalDecisionEvidence',
  );
  const dependencySnapshotId = optionalUuid(root['dependencySnapshotId'], '$.dependencySnapshotId');

  const payload = parsePayload(root['payload'], approvalDecisionEvidence);

  return {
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
  };
}

/* ------------------------------------------------------------------ */
/* handler（校验 + 编排 + 业务 + repo 调用）                            */
/* ------------------------------------------------------------------ */

export interface StartMaintenanceDeps {
  readonly store: MoldMaintenanceStore;
  readonly now: () => Date;
  readonly newId: () => string;
}

export type StartMaintenanceHandler = (raw: unknown) => CommandResult<StartMaintenanceResponse>;

export function createStartMaintenanceHandler(overrides: Partial<StartMaintenanceDeps> = {}): StartMaintenanceHandler {
  const store = overrides.store ?? new InMemoryMoldMaintenanceStore();
  const now = overrides.now ?? (() => new Date());
  const newId = overrides.newId ?? (() => randomUUID());

  return function handle(raw: unknown): CommandResult<StartMaintenanceResponse> {
    let request: ParsedRequest;
    try {
      request = parseStartMaintenanceRequest(raw);
    } catch (error) {
      if (error instanceof ValidationError) {
        return {
          ok: false,
          error: { code: 'INVALID_REQUEST', message: error.message, details: { path: error.path } },
        };
      }
      throw error;
    }

    const requestDigest = sha256Hex(canonicalize(request));
    const { payload } = request;

    // 幂等：同一 idempotencyKey + 同一请求摘要 -> 回放原回执；摘要不同 -> 冲突。
    const storedReceipt = store.findReceipt(request.idempotencyKey);
    if (storedReceipt !== undefined) {
      if (storedReceipt.requestDigest !== requestDigest) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: `idempotencyKey "${request.idempotencyKey}" was already used with a different request payload`,
            details: {
              idempotencyKey: request.idempotencyKey,
              storedDigest: storedReceipt.requestDigest,
              incomingDigest: requestDigest,
            },
          },
        };
      }
      return { ok: true, value: storedReceipt.response };
    }

    const currentVersion = store.getMoldVersion(payload.moldId);
    if (currentVersion !== undefined && currentVersion !== payload.moldExpectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `mold ${payload.moldId} is at version ${currentVersion}, expected ${payload.moldExpectedVersion}`,
          details: {
            moldId: payload.moldId,
            expectedVersion: payload.moldExpectedVersion,
            currentVersion,
          },
        },
      };
    }

    const openExecution = store.getOpenExecutionByMold(payload.moldId);
    if (openExecution !== undefined) {
      return {
        ok: false,
        error: {
          code: 'MOLD_IN_MAINTENANCE',
          message: `mold ${payload.moldId} already has an open maintenance execution ${openExecution.id}`,
          details: {
            moldId: payload.moldId,
            executionId: openExecution.id,
            requestId: openExecution.requestId,
          },
        },
      };
    }

    const existingRequest = store.getRequest(payload.requestId);
    if (existingRequest !== undefined) {
      return {
        ok: false,
        error: {
          code: 'REQUEST_ALREADY_EXISTS',
          message: `maintenance request ${payload.requestId} already exists`,
          details: { requestId: payload.requestId },
        },
      };
    }

    const nextRequestVersion = incrementVersion(payload.requestExpectedVersion);
    if (nextRequestVersion === null) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `maintenance request ${payload.requestId} version space exhausted`,
          details: { requestId: payload.requestId, expectedVersion: payload.requestExpectedVersion },
        },
      };
    }

    const completedAt = formatTimestampMicros(now());
    const startedAt = payload.actualStartedAt ?? completedAt;

    const requestView: MaintenanceRequestView = {
      id: payload.requestId,
      version: nextRequestVersion,
      moldId: payload.moldId,
      requestState: 'started',
      maintenanceKind: payload.maintenanceKind,
      plannedStartAt: payload.plannedStartAt ?? startedAt,
      plannedFinishAt: payload.plannedFinishAt,
      requestDocument: payload.requestDocument,
      currentApprovalBindingId: payload.planApprovalBindingId,
    };

    const executionView: MaintenanceExecutionView = {
      id: newId(),
      version: '1',
      requestId: payload.requestId,
      moldId: payload.moldId,
      status: 'open',
      startedAt,
      finishedAt: null,
      currentEventId: newId(),
      currentEventKind: 'maintenance_started',
    };

    const response: StartMaintenanceResponse = {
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
        kind: 'maintenance_started',
        request: requestView,
        execution: executionView,
      },
    };

    store.putMoldVersion(payload.moldId, payload.moldExpectedVersion);
    store.putRequest(requestView);
    store.putExecution(executionView);
    store.putReceipt(request.idempotencyKey, { requestDigest, response });

    return { ok: true, value: response };
  };
}

const defaultHandler = createStartMaintenanceHandler();

/** API 入口：mold.startMaintenance。 */
export const startMaintenance: StartMaintenanceHandler = defaultHandler;
