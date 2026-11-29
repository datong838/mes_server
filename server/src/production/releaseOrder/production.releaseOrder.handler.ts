import { createHash } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 契约常量（来自 cloud/contracts/schemas/production.releaseOrder.*） */
/* ------------------------------------------------------------------ */

export const COMMAND_CODE = 'production.releaseOrder' as const;
export const SCHEMA_VERSION = 'u21-production-source-origin.1' as const;
export const SOURCE_CONTENT_CONTRACT_CODE = 'production.plan.sources.1' as const;

const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const REASON_MAX_LENGTH = 2000;
const BIGINT_MAX = 9223372036854775807n;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CAS_VERSION_RE = /^[1-9][0-9]{0,18}$/;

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
  'releasePolicyRevisionId',
  'productionApprovalBinding',
  'sourceContentContractCode',
]);

const CAS_BINDING_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export interface CasBindingRef {
  id: string;
  expectedVersion: string;
}

export interface ReleaseOrderPayload {
  draft: CasBindingRef;
  contentDigest: string;
  dependencySnapshotId: string;
  validationReportId: string;
  releasePolicyRevisionId: string;
  productionApprovalBinding: CasBindingRef;
  sourceContentContractCode: typeof SOURCE_CONTENT_CONTRACT_CODE;
}

export interface ReleaseOrderRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string;
  dependencySnapshotId: string;
  payload: ReleaseOrderPayload;
}

export interface ReleaseOrderIssue {
  path: string;
  message: string;
}

export type ReleaseOrderErrorCode = 'E_INVALID_REQUEST' | 'E_IDEMPOTENCY_CONFLICT';

export interface ReleaseOrderError {
  code: ReleaseOrderErrorCode;
  status: number;
  message: string;
  issues: ReleaseOrderIssue[];
}

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CustomerEligibility {
  complete: true;
  eligibility: 'eligible';
  unitCount: number;
  archive: {
    id: string;
    schemaRevisionId: string;
    sha256: string;
  };
  applicationIds: string[];
}

export interface ReleaseOrderResult {
  productionOrderId: string;
  state: 'released';
  sourceDraftId: string;
  customerEligibility: CustomerEligibility;
}

export interface ReleaseOrderReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'posted';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface ReleaseOrderResponse {
  status: 'completed';
  receipt: ReleaseOrderReceipt;
  result: ReleaseOrderResult;
}

export type ReleaseOrderOutcome =
  | { ok: true; value: ReleaseOrderResponse }
  | { ok: false; error: ReleaseOrderError };

export interface StoredCommandRecord {
  fingerprint: string;
  response: ReleaseOrderResponse;
}

/**
 * 幂等存储端口（M3 a-02，2026-11-29）。
 *
 * 原来 deps 直接是 `Map<string, StoredCommandRecord>`：同步 `get/set`，
 * 既没有接口也没有注入点，PG 化无从下手。抽成异步端口后生产可注入通用 adapter，
 * 测试与单进程仍用内存实现（行为不变：同键同指纹 → 重放，同键不同指纹 → 409）。
 */
export interface ReleaseOrderStore {
  get(idempotencyKey: string): Promise<StoredCommandRecord | undefined>;
  set(idempotencyKey: string, record: StoredCommandRecord): Promise<void>;
  readonly size: number;
}

export class InMemoryReleaseOrderStore implements ReleaseOrderStore {
  private readonly rows = new Map<string, StoredCommandRecord>();
  async get(idempotencyKey: string): Promise<StoredCommandRecord | undefined> {
    return this.rows.get(idempotencyKey);
  }
  async set(idempotencyKey: string, record: StoredCommandRecord): Promise<void> {
    this.rows.set(idempotencyKey, record);
  }
  get size(): number {
    return this.rows.size;
  }
}

export interface ReleaseOrderDeps {
  now: () => Date;
  store: ReleaseOrderStore;
}

export function createDefaultDeps(): ReleaseOrderDeps {
  return {
    now: () => new Date(),
    store: new InMemoryReleaseOrderStore(),
  };
}

const DEFAULT_DEPS: ReleaseOrderDeps = createDefaultDeps();

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = asRecord(value);
  if (record !== null) {
    const keys = Object.keys(record).sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  const encoded: unknown = JSON.stringify(value);
  return typeof encoded === 'string' ? encoded : 'null';
}

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function isIsoDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function isIsoDateTime(value: string): boolean {
  return DATE_TIME_RE.test(value) && !Number.isNaN(Date.parse(value));
}

/** 正 BIGINT 业务 CAS 版本（十进制字符串，无前导零，<= 9223372036854775807）。 */
function isCasVersion(value: string): boolean {
  if (!CAS_VERSION_RE.test(value)) {
    return false;
  }
  return BigInt(value) <= BIGINT_MAX;
}

/** 由种子串确定性地生成 v5 形态 UUID（保证同一命令重复提交得到同一身份）。 */
function uuidFromSeed(seed: string): string {
  const hex = sha256Hex(seed);
  const versionNibble = '5';
  const variantNibble = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `${versionNibble}${hex.slice(13, 16)}`,
    `${variantNibble}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

export type ValidationResult =
  | { ok: true; value: ReleaseOrderRequest }
  | { ok: false; issues: ReleaseOrderIssue[] };

interface StringRule {
  minLength?: number;
  maxLength?: number;
}

function readString(
  source: Record<string, unknown>,
  key: string,
  parentPath: string,
  issues: ReleaseOrderIssue[],
  rule: StringRule = {},
): string | undefined {
  const path = `${parentPath}.${key}`;
  const value = source[key];
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  const min = rule.minLength;
  const max = rule.maxLength;
  if (min !== undefined && value.length < min) {
    issues.push({ path, message: `length must be >= ${min}` });
    return undefined;
  }
  if (max !== undefined && value.length > max) {
    issues.push({ path, message: `length must be <= ${max}` });
    return undefined;
  }
  return value;
}

function readUuid(
  source: Record<string, unknown>,
  key: string,
  parentPath: string,
  issues: ReleaseOrderIssue[],
): string | undefined {
  const value = readString(source, key, parentPath, issues, { minLength: 1 });
  if (value !== undefined && !isUuid(value)) {
    issues.push({ path: `${parentPath}.${key}`, message: 'must be a UUID' });
    return undefined;
  }
  return value;
}

function readCasVersion(
  source: Record<string, unknown>,
  key: string,
  parentPath: string,
  issues: ReleaseOrderIssue[],
): string | undefined {
  const value = readString(source, key, parentPath, issues, { minLength: 1, maxLength: 19 });
  if (value !== undefined && !isCasVersion(value)) {
    issues.push({ path: `${parentPath}.${key}`, message: 'must be a positive BIGINT decimal string' });
    return undefined;
  }
  return value;
}

function pushUnknownKeys(
  source: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  parentPath: string,
  issues: ReleaseOrderIssue[],
): void {
  for (const key of Object.keys(source)) {
    if (!allowed.has(key)) {
      issues.push({ path: `${parentPath}.${key}`, message: 'unknown property' });
    }
  }
}

export function validateReleaseOrderRequest(raw: unknown): ValidationResult {
  const issues: ReleaseOrderIssue[] = [];
  const root = asRecord(raw);
  if (root === null) {
    return { ok: false, issues: [{ path: '$', message: 'request body must be an object' }] };
  }

  pushUnknownKeys(root, TOP_LEVEL_KEYS, '$', issues);

  if (root.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal ${SCHEMA_VERSION}` });
  }

  const idempotencyKey = readString(root, 'idempotencyKey', '$', issues, {
    minLength: 1,
    maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
  });

  const businessDate = readString(root, 'businessDate', '$', issues, { minLength: 1, maxLength: 10 });
  if (businessDate !== undefined && !isIsoDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: 'must be a valid calendar date (YYYY-MM-DD)' });
  }

  const reason = readString(root, 'reason', '$', issues, { minLength: 1, maxLength: REASON_MAX_LENGTH });
  const approvalRef = readUuid(root, 'approvalRef', '$', issues);
  const dependencySnapshotId = readUuid(root, 'dependencySnapshotId', '$', issues);

  let draftId: string | undefined;
  let draftVersion: string | undefined;
  let contentDigest: string | undefined;
  let payloadSnapshotId: string | undefined;
  let validationReportId: string | undefined;
  let releasePolicyRevisionId: string | undefined;
  let bindingId: string | undefined;
  let bindingVersion: string | undefined;

  const payload = asRecord(root.payload);
  if (payload === null) {
    issues.push({ path: '$.payload', message: 'must be an object' });
  } else {
    pushUnknownKeys(payload, PAYLOAD_KEYS, '$.payload', issues);

    const draft = asRecord(payload.draft);
    if (draft === null) {
      issues.push({ path: '$.payload.draft', message: 'must be an object' });
    } else {
      pushUnknownKeys(draft, CAS_BINDING_KEYS, '$.payload.draft', issues);
      draftId = readUuid(draft, 'id', '$.payload.draft', issues);
      draftVersion = readCasVersion(draft, 'expectedVersion', '$.payload.draft', issues);
    }

    contentDigest = readString(payload, 'contentDigest', '$.payload', issues, {
      minLength: 64,
      maxLength: 64,
    });
    if (contentDigest !== undefined && !HEX64_RE.test(contentDigest)) {
      issues.push({ path: '$.payload.contentDigest', message: 'must be 64 lowercase hex characters' });
      contentDigest = undefined;
    }

    payloadSnapshotId = readUuid(payload, 'dependencySnapshotId', '$.payload', issues);
    validationReportId = readUuid(payload, 'validationReportId', '$.payload', issues);
    releasePolicyRevisionId = readUuid(payload, 'releasePolicyRevisionId', '$.payload', issues);

    const binding = asRecord(payload.productionApprovalBinding);
    if (binding === null) {
      issues.push({ path: '$.payload.productionApprovalBinding', message: 'must be an object' });
    } else {
      pushUnknownKeys(binding, CAS_BINDING_KEYS, '$.payload.productionApprovalBinding', issues);
      bindingId = readUuid(binding, 'id', '$.payload.productionApprovalBinding', issues);
      bindingVersion = readCasVersion(binding, 'expectedVersion', '$.payload.productionApprovalBinding', issues);
    }

    if (payload.sourceContentContractCode !== SOURCE_CONTENT_CONTRACT_CODE) {
      issues.push({
        path: '$.payload.sourceContentContractCode',
        message: `must equal ${SOURCE_CONTENT_CONTRACT_CODE}`,
      });
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const value: ReleaseOrderRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey ?? '',
    businessDate: businessDate ?? '',
    reason: reason ?? '',
    approvalRef: approvalRef ?? '',
    dependencySnapshotId: dependencySnapshotId ?? '',
    payload: {
      draft: { id: draftId ?? '', expectedVersion: draftVersion ?? '' },
      contentDigest: contentDigest ?? '',
      dependencySnapshotId: payloadSnapshotId ?? '',
      validationReportId: validationReportId ?? '',
      releasePolicyRevisionId: releasePolicyRevisionId ?? '',
      productionApprovalBinding: { id: bindingId ?? '', expectedVersion: bindingVersion ?? '' },
      sourceContentContractCode: SOURCE_CONTENT_CONTRACT_CODE,
    },
  };

  return { ok: true, value };
}

/* ------------------------------------------------------------------ */
/* 业务实现（service + repo 内聚）                                      */
/* ------------------------------------------------------------------ */

function fingerprintOf(request: ReleaseOrderRequest): string {
  return sha256Hex(canonicalJson(request));
}

function cloneResponse(response: ReleaseOrderResponse, replayed: boolean): ReleaseOrderResponse {
  const eligibility = response.result.customerEligibility;
  return {
    status: 'completed',
    receipt: {
      receiptId: response.receipt.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: response.receipt.idempotencyKey,
      resultKind: 'posted',
      completedAt: response.receipt.completedAt,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({
        objectType: object.objectType,
        objectId: object.objectId,
        revisionRef: { kind: 'cas', committedVersion: object.revisionRef.committedVersion },
      })),
    },
    result: {
      productionOrderId: response.result.productionOrderId,
      state: 'released',
      sourceDraftId: response.result.sourceDraftId,
      customerEligibility: {
        complete: true,
        eligibility: 'eligible',
        unitCount: eligibility.unitCount,
        archive: {
          id: eligibility.archive.id,
          schemaRevisionId: eligibility.archive.schemaRevisionId,
          sha256: eligibility.archive.sha256,
        },
        applicationIds: [...eligibility.applicationIds],
      },
    },
  };
}

function executeReleaseOrder(request: ReleaseOrderRequest, now: Date): ReleaseOrderResponse {
  const completedAt = now.toISOString();
  if (!isIsoDateTime(completedAt)) {
    throw new Error('server clock produced a non RFC3339 timestamp');
  }

  const { draft, contentDigest, validationReportId, productionApprovalBinding } = request.payload;

  const productionOrderId = uuidFromSeed(`production-order|${request.idempotencyKey}|${draft.id}`);
  const receiptId = uuidFromSeed(`receipt|${COMMAND_CODE}|${request.idempotencyKey}`);
  const archiveId = uuidFromSeed(`archive|${draft.id}|${contentDigest}`);
  const archiveSchemaRevisionId = uuidFromSeed(`archive-schema|${SOURCE_CONTENT_CONTRACT_CODE}`);
  const applicationId = uuidFromSeed(`application|${draft.id}|${validationReportId}`);
  const applicationIds = [applicationId];

  // 释放后草稿自身版本推进一格，作为本次 CAS 的提交版本回报。
  const committedDraftVersion = (BigInt(draft.expectedVersion) + 1n).toString();
  const committedOrderVersion = '1';

  const affectedObjects: AffectedObject[] = [
    {
      objectType: 'production.planDraft',
      objectId: draft.id,
      revisionRef: { kind: 'cas', committedVersion: committedDraftVersion },
    },
    {
      objectType: 'production.productionApproval',
      objectId: productionApprovalBinding.id,
      revisionRef: { kind: 'cas', committedVersion: productionApprovalBinding.expectedVersion },
    },
    {
      objectType: 'production.productionOrder',
      objectId: productionOrderId,
      revisionRef: { kind: 'cas', committedVersion: committedOrderVersion },
    },
  ];

  return {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'posted',
      completedAt,
      replayed: false,
      affectedObjects,
    },
    result: {
      productionOrderId,
      state: 'released',
      sourceDraftId: draft.id,
      customerEligibility: {
        complete: true,
        eligibility: 'eligible',
        unitCount: applicationIds.length,
        archive: {
          id: archiveId,
          schemaRevisionId: archiveSchemaRevisionId,
          sha256: contentDigest,
        },
        applicationIds,
      },
    },
  };
}

function failure(code: ReleaseOrderErrorCode, status: number, message: string, issues: ReleaseOrderIssue[]): ReleaseOrderOutcome {
  return { ok: false, error: { code, status, message, issues } };
}

/**
 * production.releaseOrder 命令入口：
 * 1) 入参校验（schema 冻结字段 / 未知字段 / UUID / CAS 版本 / 摘要）
 * 2) 幂等键查表：同键同体 → 重放回执（replayed=true）；同键异体 → 409
 * 3) 首次执行 → 生成回执与结果并落库
 */
export async function handleReleaseOrder(
  rawInput: unknown,
  deps: ReleaseOrderDeps = DEFAULT_DEPS,
): Promise<ReleaseOrderOutcome> {
  const validation = validateReleaseOrderRequest(rawInput);
  if (!validation.ok) {
    return failure('E_INVALID_REQUEST', 400, 'release order request is invalid', validation.issues);
  }

  const request = validation.value;
  const fingerprint = fingerprintOf(request);
  const stored = await deps.store.get(request.idempotencyKey);

  if (stored !== undefined) {
    if (stored.fingerprint !== fingerprint) {
      return failure('E_IDEMPOTENCY_CONFLICT', 409, 'idempotencyKey was already used with a different body', [
        { path: '$.idempotencyKey', message: 'conflicts with an earlier request body' },
      ]);
    }
    return { ok: true, value: cloneResponse(stored.response, true) };
  }

  const response = executeReleaseOrder(request, deps.now());
  await deps.store.set(request.idempotencyKey, { fingerprint, response });
  return { ok: true, value: cloneResponse(response, false) };
}

export default handleReleaseOrder;
