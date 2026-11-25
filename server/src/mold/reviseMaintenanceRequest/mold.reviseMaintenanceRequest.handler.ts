/**
 * mold.reviseMaintenanceRequest
 *
 * 修订模具保养请求（draft 态下替换 maintenanceKind / 计划时间 / 文档版本引用）。
 * 分层：
 *   - handler：入参校验（契约冻结 schema）+ 编排 + 统一错误码
 *   - service：业务规则（幂等、乐观锁版本推进、主体/关系一致性）
 *   - repo   ：内存存储（molds / requests / idempotency）
 * 契约：cloud/contracts/schemas/mold.reviseMaintenanceRequest.{request,response}.schema.json
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'mold.reviseMaintenanceRequest' as const;
export const SCHEMA_VERSION = 'u22-mold-maintenance.design.2' as const;

const MAX_INT64 = 9223372036854775807n;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^[1-9][0-9]{0,18}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/;

// ---------------------------------------------------------------------------
// 领域类型（与冻结契约字段一一对应）
// ---------------------------------------------------------------------------

export type MaintenanceKind = 'repair' | 'service' | 'clean';
export type MoldStatus = 'ready' | 'in_use' | 'repair' | 'retired';

export interface EvidenceRef {
  schemaRevisionId: string;
  documentRevisionId: string;
  digest: string;
}

export interface VersionedRef {
  id: string;
  expectedVersion: string;
}

export interface SourceEventRef {
  namespace: string;
  key: string;
}

export interface ReplacementBody {
  maintenanceKind: MaintenanceKind;
  kindDefinition: EvidenceRef;
  plannedStartAt: string | null;
  plannedFinishAt: string | null;
}

export interface ReviseMaintenanceRequestPayload {
  mold: VersionedRef;
  maintenancePolicyRevisionId: string;
  sourceCapture: EvidenceRef;
  sourceSetDigest: string;
  sourceEvent: SourceEventRef;
  request: VersionedRef;
  replacementBody: ReplacementBody;
}

export interface ReviseMaintenanceRequestInput {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  subjectId: string;
  approvalRef: string | null;
  authorizationPolicyRevisionId: string;
  approvalDecisionEvidence: EvidenceRef;
  dependencySnapshotId: string;
  payload: ReviseMaintenanceRequestPayload;
}

export interface ReviseMaintenanceReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  requestDigest: string;
  completedAt: string;
  replayed: false;
}

export interface RevisedRequestView {
  id: string;
  version: string;
  moldId: string;
  requestState: 'draft';
  maintenanceKind: MaintenanceKind;
  plannedStartAt: string | null;
  plannedFinishAt: string | null;
  requestDocument: EvidenceRef;
  currentApprovalBindingId: string | null;
}

export interface RevisedMoldView {
  id: string;
  version: string;
  status: MoldStatus;
  technicalEligibility: 'unchanged';
  subjectId: string;
}

export interface ReviseMaintenanceResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  status: 'completed';
  receipt: ReviseMaintenanceReceipt;
  result: {
    kind: 'request_revised';
    request: RevisedRequestView;
    execution: null;
    mold: RevisedMoldView;
  };
}

export type CommandErrorCode =
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SUBJECT_MISMATCH'
  | 'RELATION_MISMATCH';

export interface CommandError {
  code: CommandErrorCode;
  message: string;
  httpStatus: number;
  details: Record<string, unknown>;
}

export type CommandResult<T> = { ok: true; value: T } | { ok: false; error: CommandError };

function fail<T>(
  code: CommandErrorCode,
  message: string,
  httpStatus: number,
  details: Record<string, unknown>,
): CommandResult<T> {
  return { ok: false, error: { code, message, httpStatus, details } };
}

// ---------------------------------------------------------------------------
// Repo（内存实现，可替换）
// ---------------------------------------------------------------------------

export interface MoldRecord {
  id: string;
  version: string;
  status: MoldStatus;
  subjectId: string;
}

export interface MaintenanceRequestRecord {
  id: string;
  version: string;
  moldId: string;
  subjectId: string;
  requestState: 'draft';
  maintenanceKind: MaintenanceKind;
  plannedStartAt: string | null;
  plannedFinishAt: string | null;
  requestDocument: EvidenceRef;
  currentApprovalBindingId: string | null;
}

export interface IdempotencyRecord {
  requestDigest: string;
  response: ReviseMaintenanceResponse;
}

export interface MoldStore {
  molds: Map<string, MoldRecord>;
  requests: Map<string, MaintenanceRequestRecord>;
  idempotency: Map<string, IdempotencyRecord>;
}

export function createMoldStore(): MoldStore {
  return {
    molds: new Map<string, MoldRecord>(),
    requests: new Map<string, MaintenanceRequestRecord>(),
    idempotency: new Map<string, IdempotencyRecord>(),
  };
}

export const defaultMoldStore: MoldStore = createMoldStore();

export interface MoldStoreSeed {
  molds?: readonly MoldRecord[];
  requests?: readonly MaintenanceRequestRecord[];
}

export function resetMoldStore(store: MoldStore = defaultMoldStore): void {
  store.molds.clear();
  store.requests.clear();
  store.idempotency.clear();
}

export function seedMoldStore(seed: MoldStoreSeed, store: MoldStore = defaultMoldStore): void {
  for (const mold of seed.molds ?? []) {
    store.molds.set(mold.id, { ...mold });
  }
  for (const request of seed.requests ?? []) {
    store.requests.set(request.id, { ...request, requestDocument: { ...request.requestDocument } });
  }
}

// ---------------------------------------------------------------------------
// 通用工具：canonical JSON / digest / 时间戳
// ---------------------------------------------------------------------------

export function canonicalize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys
      .filter((key) => obj[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalize(obj[key])}`);
    return `{${parts.join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return 'null';
  }
  return JSON.stringify(value) ?? 'null';
}

export function digestOf(input: ReviseMaintenanceRequestInput): string {
  return createHash('sha256').update(canonicalize(input), 'utf8').digest('hex');
}

export function formatMicroTimestamp(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const seconds = iso.slice(0, 19);
  const millis = iso.slice(20, 23);
  return `${seconds}.${millis}000Z`;
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

interface Issue {
  path: string;
  message: string;
}

const TOP_LEVEL_REQUIRED = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'subjectId',
  'authorizationPolicyRevisionId',
  'approvalDecisionEvidence',
  'dependencySnapshotId',
  'payload',
] as const;

const TOP_LEVEL_ALLOWED = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'subjectId',
  'approvalRef',
  'authorizationPolicyRevisionId',
  'approvalDecisionEvidence',
  'dependencySnapshotId',
  'payload',
] as const;

const PAYLOAD_REQUIRED = [
  'mold',
  'maintenancePolicyRevisionId',
  'sourceCapture',
  'sourceSetDigest',
  'sourceEvent',
  'request',
  'replacementBody',
] as const;

const PAYLOAD_ALLOWED = PAYLOAD_REQUIRED;

const EVIDENCE_KEYS = ['schemaRevisionId', 'documentRevisionId', 'digest'] as const;
const VERSIONED_REF_KEYS = ['id', 'expectedVersion'] as const;
const SOURCE_EVENT_KEYS = ['namespace', 'key'] as const;
const MAINTENANCE_KINDS: readonly MaintenanceKind[] = ['repair', 'service', 'clean'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkKeys(
  obj: Record<string, unknown>,
  path: string,
  required: readonly string[],
  allowed: readonly string[],
  issues: Issue[],
): void {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
      issues.push({ path: `${path}.${key}`, message: 'is required' });
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: 'is not allowed' });
    }
  }
}

function requireBoundedString(
  value: unknown,
  path: string,
  min: number,
  max: number,
  issues: Issue[],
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

function requireUuid(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (!UUID_RE.test(value)) {
    issues.push({ path, message: 'must match format uuid' });
    return undefined;
  }
  return value;
}

function requireUuidOrNull(value: unknown, path: string, issues: Issue[]): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return requireUuid(value, path, issues) ?? null;
}

function requireSha256(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (!SHA256_RE.test(value)) {
    issues.push({ path, message: 'must match ^[0-9a-f]{64}$' });
    return undefined;
  }
  return value;
}

function requireVersionString(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (!VERSION_RE.test(value)) {
    issues.push({ path, message: 'must match ^[1-9][0-9]{0,18}$' });
    return undefined;
  }
  if (BigInt(value) > MAX_INT64) {
    issues.push({ path, message: 'must be <= 9223372036854775807' });
    return undefined;
  }
  return value;
}

function requireDate(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  const matched = DATE_RE.exec(value);
  if (!matched) {
    issues.push({ path, message: 'must match format date (YYYY-MM-DD)' });
    return undefined;
  }
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    issues.push({ path, message: 'is not a valid calendar date' });
    return undefined;
  }
  return value;
}

function requireDateTimeOrNull(value: unknown, path: string, issues: Issue[]): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return null;
  }
  if (!DATE_TIME_RE.test(value) || Number.isNaN(Date.parse(value))) {
    issues.push({ path, message: 'must match format date-time with timezone offset' });
    return null;
  }
  return value;
}

function requireEnum<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
  issues: Issue[],
): T | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (!allowed.includes(value as T)) {
    issues.push({ path, message: `must be one of ${allowed.join(' | ')}` });
    return undefined;
  }
  return value as T;
}

function validateEvidence(raw: unknown, path: string, issues: Issue[]): EvidenceRef | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  checkKeys(raw, path, EVIDENCE_KEYS, EVIDENCE_KEYS, issues);
  const schemaRevisionId = requireUuid(raw.schemaRevisionId, `${path}.schemaRevisionId`, issues);
  const documentRevisionId = requireUuid(raw.documentRevisionId, `${path}.documentRevisionId`, issues);
  const digest = requireSha256(raw.digest, `${path}.digest`, issues);
  if (!schemaRevisionId || !documentRevisionId || !digest) {
    return undefined;
  }
  return { schemaRevisionId, documentRevisionId, digest };
}

function validateVersionedRef(raw: unknown, path: string, issues: Issue[]): VersionedRef | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  checkKeys(raw, path, VERSIONED_REF_KEYS, VERSIONED_REF_KEYS, issues);
  const id = requireUuid(raw.id, `${path}.id`, issues);
  const expectedVersion = requireVersionString(raw.expectedVersion, `${path}.expectedVersion`, issues);
  if (!id || !expectedVersion) {
    return undefined;
  }
  return { id, expectedVersion };
}

function validateSourceEvent(raw: unknown, path: string, issues: Issue[]): SourceEventRef | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  checkKeys(raw, path, SOURCE_EVENT_KEYS, SOURCE_EVENT_KEYS, issues);
  const namespace = requireBoundedString(raw.namespace, `${path}.namespace`, 1, 64, issues);
  const key = requireBoundedString(raw.key, `${path}.key`, 1, 128, issues);
  if (!namespace || !key) {
    return undefined;
  }
  return { namespace, key };
}

function validateReplacementBody(raw: unknown, path: string, issues: Issue[]): ReplacementBody | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const maintenanceKind = requireEnum(raw.maintenanceKind, `${path}.maintenanceKind`, MAINTENANCE_KINDS, issues);
  const kindDefinition = validateEvidence(raw.kindDefinition, `${path}.kindDefinition`, issues);
  const plannedStartAt = requireDateTimeOrNull(raw.plannedStartAt, `${path}.plannedStartAt`, issues);
  const plannedFinishAt = requireDateTimeOrNull(raw.plannedFinishAt, `${path}.plannedFinishAt`, issues);
  if (!maintenanceKind || !kindDefinition) {
    return undefined;
  }
  if (plannedStartAt && plannedFinishAt && Date.parse(plannedFinishAt) < Date.parse(plannedStartAt)) {
    issues.push({ path: `${path}.plannedFinishAt`, message: 'must not be earlier than plannedStartAt' });
    return undefined;
  }
  return { maintenanceKind, kindDefinition, plannedStartAt, plannedFinishAt };
}

function validatePayload(
  raw: unknown,
  path: string,
  issues: Issue[],
): ReviseMaintenanceRequestPayload | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  checkKeys(raw, path, PAYLOAD_REQUIRED, PAYLOAD_ALLOWED, issues);
  const mold = validateVersionedRef(raw.mold, `${path}.mold`, issues);
  const maintenancePolicyRevisionId = requireUuid(
    raw.maintenancePolicyRevisionId,
    `${path}.maintenancePolicyRevisionId`,
    issues,
  );
  const sourceCapture = validateEvidence(raw.sourceCapture, `${path}.sourceCapture`, issues);
  const sourceSetDigest = requireSha256(raw.sourceSetDigest, `${path}.sourceSetDigest`, issues);
  const sourceEvent = validateSourceEvent(raw.sourceEvent, `${path}.sourceEvent`, issues);
  const request = validateVersionedRef(raw.request, `${path}.request`, issues);
  const replacementBody = validateReplacementBody(raw.replacementBody, `${path}.replacementBody`, issues);
  if (
    !mold ||
    !maintenancePolicyRevisionId ||
    !sourceCapture ||
    !sourceSetDigest ||
    !sourceEvent ||
    !request ||
    !replacementBody
  ) {
    return undefined;
  }
  return {
    mold,
    maintenancePolicyRevisionId,
    sourceCapture,
    sourceSetDigest,
    sourceEvent,
    request,
    replacementBody,
  };
}

export function validateReviseMaintenanceRequest(raw: unknown): {
  issues: Issue[];
  value?: ReviseMaintenanceRequestInput;
} {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) {
    issues.push({ path: '$', message: 'must be an object' });
    return { issues };
  }
  checkKeys(raw, '$', TOP_LEVEL_REQUIRED, TOP_LEVEL_ALLOWED, issues);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }
  const idempotencyKey = requireBoundedString(raw.idempotencyKey, '$.idempotencyKey', 1, 128, issues);
  const businessDate = requireDate(raw.businessDate, '$.businessDate', issues);
  const reason = requireBoundedString(raw.reason, '$.reason', 1, 2000, issues);
  const subjectId = requireUuid(raw.subjectId, '$.subjectId', issues);
  const approvalRef = requireUuidOrNull(raw.approvalRef, '$.approvalRef', issues);
  const authorizationPolicyRevisionId = requireUuid(
    raw.authorizationPolicyRevisionId,
    '$.authorizationPolicyRevisionId',
    issues,
  );
  const approvalDecisionEvidence = validateEvidence(
    raw.approvalDecisionEvidence,
    '$.approvalDecisionEvidence',
    issues,
  );
  const dependencySnapshotId = requireUuid(raw.dependencySnapshotId, '$.dependencySnapshotId', issues);
  const payload = validatePayload(raw.payload, '$.payload', issues);

  if (
    !idempotencyKey ||
    !businessDate ||
    !reason ||
    !subjectId ||
    !authorizationPolicyRevisionId ||
    !approvalDecisionEvidence ||
    !dependencySnapshotId ||
    !payload
  ) {
    return { issues };
  }

  return {
    issues,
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

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function cloneResponse(response: ReviseMaintenanceResponse): ReviseMaintenanceResponse {
  return JSON.parse(JSON.stringify(response)) as ReviseMaintenanceResponse;
}

function toBigIntVersion(value: string): bigint {
  return BigInt(value);
}

function executeRevise(
  input: ReviseMaintenanceRequestInput,
  store: MoldStore,
  now: () => Date,
): CommandResult<ReviseMaintenanceResponse> {
  const requestDigest = digestOf(input);

  // 1) 幂等：同 key + 同 digest 直接返回既有回执；同 key 不同内容视为冲突
  const cached = store.idempotency.get(input.idempotencyKey);
  if (cached) {
    if (cached.requestDigest !== requestDigest) {
      return fail('IDEMPOTENCY_CONFLICT', '同一 idempotencyKey 已用于不同内容的请求', 409, {
        idempotencyKey: input.idempotencyKey,
        storedRequestDigest: cached.requestDigest,
        incomingRequestDigest: requestDigest,
      });
    }
    return { ok: true, value: cloneResponse(cached.response) };
  }

  // 2) 加载并校验存在性
  const requestRecord = store.requests.get(input.payload.request.id);
  if (!requestRecord) {
    return fail('NOT_FOUND', '模具保养请求不存在', 404, {
      entity: 'mold_maintenance_request',
      id: input.payload.request.id,
    });
  }
  const moldRecord = store.molds.get(input.payload.mold.id);
  if (!moldRecord) {
    return fail('NOT_FOUND', '模具不存在', 404, { entity: 'mold', id: input.payload.mold.id });
  }

  // 3) 关系与主体一致性
  if (requestRecord.moldId !== moldRecord.id) {
    return fail('RELATION_MISMATCH', '保养请求不属于指定模具', 409, {
      requestId: requestRecord.id,
      requestMoldId: requestRecord.moldId,
      moldId: moldRecord.id,
    });
  }
  if (requestRecord.subjectId !== input.subjectId) {
    return fail('SUBJECT_MISMATCH', 'business subject 与目标保养请求不匹配', 403, {
      requestId: requestRecord.id,
      expectedSubjectId: requestRecord.subjectId,
      actualSubjectId: input.subjectId,
    });
  }

  // 4) 乐观锁
  const requestExpected = toBigIntVersion(input.payload.request.expectedVersion);
  const moldExpected = toBigIntVersion(input.payload.mold.expectedVersion);
  const requestActual = toBigIntVersion(requestRecord.version);
  const moldActual = toBigIntVersion(moldRecord.version);

  if (requestExpected !== requestActual) {
    return fail('VERSION_CONFLICT', '保养请求版本已变更，请重新读取后再提交', 409, {
      entity: 'mold_maintenance_request',
      id: requestRecord.id,
      expectedVersion: requestExpected.toString(),
      actualVersion: requestActual.toString(),
    });
  }
  if (moldExpected !== moldActual) {
    return fail('VERSION_CONFLICT', '模具版本已变更，请重新读取后再提交', 409, {
      entity: 'mold',
      id: moldRecord.id,
      expectedVersion: moldExpected.toString(),
      actualVersion: moldActual.toString(),
    });
  }

  const nextRequestVersion = requestActual + 1n;
  const nextMoldVersion = moldActual + 1n;
  if (nextRequestVersion > MAX_INT64 || nextMoldVersion > MAX_INT64) {
    return fail('VERSION_CONFLICT', '版本号超出 int64 上限', 409, {
      entity: 'mold_maintenance_request',
      id: requestRecord.id,
    });
  }

  // 5) 应用修订
  const body = input.payload.replacementBody;
  const nextRequest: MaintenanceRequestRecord = {
    ...requestRecord,
    version: nextRequestVersion.toString(),
    requestState: 'draft',
    maintenanceKind: body.maintenanceKind,
    plannedStartAt: body.plannedStartAt,
    plannedFinishAt: body.plannedFinishAt,
    requestDocument: { ...body.kindDefinition },
    currentApprovalBindingId: input.approvalRef,
  };
  const nextMold: MoldRecord = { ...moldRecord, version: nextMoldVersion.toString() };

  const completedAt = formatMicroTimestamp(now());
  const response: ReviseMaintenanceResponse = {
    schemaVersion: SCHEMA_VERSION,
    status: 'completed',
    receipt: {
      receiptId: randomUUID(),
      commandCode: COMMAND_CODE,
      idempotencyKey: input.idempotencyKey,
      requestDigest,
      completedAt,
      replayed: false,
    },
    result: {
      kind: 'request_revised',
      request: {
        id: nextRequest.id,
        version: nextRequest.version,
        moldId: nextRequest.moldId,
        requestState: 'draft',
        maintenanceKind: nextRequest.maintenanceKind,
        plannedStartAt: nextRequest.plannedStartAt,
        plannedFinishAt: nextRequest.plannedFinishAt,
        requestDocument: { ...nextRequest.requestDocument },
        currentApprovalBindingId: nextRequest.currentApprovalBindingId,
      },
      execution: null,
      mold: {
        id: nextMold.id,
        version: nextMold.version,
        status: nextMold.status,
        technicalEligibility: 'unchanged',
        subjectId: nextMold.subjectId,
      },
    },
  };

  // 6) 提交（无 await，逻辑上原子）
  store.requests.set(nextRequest.id, nextRequest);
  store.molds.set(nextMold.id, nextMold);
  store.idempotency.set(input.idempotencyKey, { requestDigest, response: cloneResponse(response) });

  return { ok: true, value: response };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export interface HandlerContext {
  readonly store?: MoldStore;
  readonly now?: () => Date;
}

export async function reviseMaintenanceRequest(
  rawInput: unknown,
  ctx: HandlerContext = {},
): Promise<CommandResult<ReviseMaintenanceResponse>> {
  const store = ctx.store ?? defaultMoldStore;
  const now = ctx.now ?? (() => new Date());

  const { issues, value } = validateReviseMaintenanceRequest(rawInput);
  if (!value || issues.length > 0) {
    return fail('VALIDATION_FAILED', '请求参数校验失败', 400, {
      commandCode: COMMAND_CODE,
      issues,
    });
  }

  return executeRevise(value, store, now);
}

export const handler = reviseMaintenanceRequest;
export default reviseMaintenanceRequest;
