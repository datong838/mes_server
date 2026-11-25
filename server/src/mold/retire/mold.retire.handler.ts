/**
 * mold.retire —— 受控模具报废（冻结契约 u21-core.1）
 *
 * 分层（同文件内合并，保持写域最小）：
 *  - handler : 入参校验 parseMoldRetireRequest + 编排 moldRetire
 *  - service : 报废状态迁移、幂等回执生成（内联于 moldRetire）
 *  - repo    : MoldRepository / ReceiptRepository 端口 + 内存实现（本地契约校验与测试用）
 *
 * 错误码：
 *  - MOLD_RETIRE_INVALID_ARGUMENT      入参不满足冻结 schema
 *  - MOLD_RETIRE_NOT_FOUND             目标模具不存在
 *  - MOLD_RETIRE_VERSION_CONFLICT      expectedVersion 与当前版本不一致
 *  - MOLD_RETIRE_PRECONDITION_FAILED   状态/依赖前置条件不满足（审批、证据、政策）
 *  - MOLD_RETIRE_IDEMPOTENCY_CONFLICT  幂等键复用但载荷不同
 */
import { createHash } from 'node:crypto';

export const MOLD_RETIRE_COMMAND_CODE = 'mold.retire' as const;
export const SUPPORTED_SCHEMA_VERSION = 'u21-core.1' as const;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/* ------------------------------------------------------------------ 类型 */

export type MoldRetireErrorCode =
  | 'MOLD_RETIRE_INVALID_ARGUMENT'
  | 'MOLD_RETIRE_NOT_FOUND'
  | 'MOLD_RETIRE_VERSION_CONFLICT'
  | 'MOLD_RETIRE_PRECONDITION_FAILED'
  | 'MOLD_RETIRE_IDEMPOTENCY_CONFLICT';

export interface MoldRetireError {
  code: MoldRetireErrorCode;
  message: string;
  field?: string;
}

export interface MoldRetireRequestPayloadMold {
  id: string;
  expectedVersion: number;
}

export interface MoldRetireRequestPayload {
  mold: MoldRetireRequestPayloadMold;
  impactSnapshotId: string;
  disposalEvidenceRevisionIds: string[];
  retirementPolicyRevisionId: string;
  retiredAt: string;
}

export interface MoldRetireRequest {
  schemaVersion: typeof SUPPORTED_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string;
  dependencySnapshotId?: string;
  payload: MoldRetireRequestPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface Receipt {
  receiptId: string;
  commandCode: typeof MOLD_RETIRE_COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'posted';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface MoldRetireResponse {
  status: 'completed';
  receipt: Receipt;
  result: { moldId: string };
}

export type MoldRetireResult =
  | { ok: true; value: MoldRetireResponse }
  | { ok: false; error: MoldRetireError };

/* ------------------------------------------------------------------ 端口 */

export type MoldStatus = 'active' | 'retired';

export interface MoldRecord {
  id: string;
  version: number;
  status: MoldStatus;
  retiredAt?: string;
}

export interface MoldRepository {
  findById(id: string): Promise<MoldRecord | undefined>;
  save(record: MoldRecord): Promise<void>;
}

export interface StoredReceipt {
  receiptId: string;
  idempotencyKey: string;
  fingerprint: string;
  response: MoldRetireResponse;
}

export interface ReceiptRepository {
  findByIdempotencyKey(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  save(receipt: StoredReceipt): Promise<void>;
}

export type DependencyCheck = { ok: true } | { ok: false; reason: string };

export interface ApprovalCheckInput {
  approvalRef: string;
  dependencySnapshotId?: string;
}

export interface EvidenceCheckInput {
  revisionIds: readonly string[];
  impactSnapshotId: string;
  dependencySnapshotId?: string;
}

export interface PolicyCheckInput {
  revisionId: string;
  dependencySnapshotId?: string;
}

export interface RetireDependencyGateway {
  checkApproval(input: ApprovalCheckInput): Promise<DependencyCheck>;
  checkEvidence(input: EvidenceCheckInput): Promise<DependencyCheck>;
  checkPolicy(input: PolicyCheckInput): Promise<DependencyCheck>;
}

export interface MoldRetireDeps {
  molds: MoldRepository;
  receipts: ReceiptRepository;
  dependencies: RetireDependencyGateway;
  now?: () => Date;
}

/* -------------------------------------------------------------- 输入校验 */

class InvalidRequest extends Error {
  readonly field: string;

  constructor(field: string, detail: string) {
    super(`字段 ${field} 非法: ${detail}`);
    this.name = 'InvalidRequest';
    this.field = field;
  }
}

export type ParseMoldRetireRequestResult =
  | { ok: true; value: MoldRetireRequest }
  | { ok: false; error: MoldRetireError };

function childPath(parent: string, key: string): string {
  return parent === '$' ? key : `${parent}.${key}`;
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidRequest(path, '必须是 JSON 对象');
  }
  return value as Record<string, unknown>;
}

function assertOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const allow = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allow.has(key)) {
      throw new InvalidRequest(childPath(path, key), '不允许的字段（additionalProperties=false）');
    }
  }
}

function requireString(obj: Record<string, unknown>, key: string, parent: string, min: number, max: number): string {
  const path = childPath(parent, key);
  const raw = obj[key];
  if (typeof raw !== 'string') {
    throw new InvalidRequest(path, '必须是字符串');
  }
  if (raw.length < min || raw.length > max) {
    throw new InvalidRequest(path, `长度必须在 ${min}..${max} 之间`);
  }
  return raw;
}

function requireUuid(obj: Record<string, unknown>, key: string, parent: string): string {
  const path = childPath(parent, key);
  const raw = obj[key];
  if (typeof raw !== 'string') {
    throw new InvalidRequest(path, '必须是 UUID 字符串');
  }
  if (!UUID_RE.test(raw)) {
    throw new InvalidRequest(path, '必须是合法的 UUID');
  }
  return raw;
}

function requirePositiveInteger(obj: Record<string, unknown>, key: string, parent: string): number {
  const path = childPath(parent, key);
  const raw = obj[key];
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new InvalidRequest(path, '必须是 >= 1 的整数');
  }
  return raw;
}

function requireUuidArray(
  obj: Record<string, unknown>,
  key: string,
  parent: string,
  min: number,
  max: number,
): string[] {
  const path = childPath(parent, key);
  const raw = obj[key];
  if (!Array.isArray(raw)) {
    throw new InvalidRequest(path, '必须是数组');
  }
  if (raw.length < min || raw.length > max) {
    throw new InvalidRequest(path, `元素数量必须在 ${min}..${max} 之间`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i];
    if (typeof item !== 'string' || !UUID_RE.test(item)) {
      throw new InvalidRequest(`${path}[${i}]`, '必须是合法的 UUID');
    }
    out.push(item);
  }
  return out;
}

function requireDateTime(obj: Record<string, unknown>, key: string, parent: string): string {
  const path = childPath(parent, key);
  const raw = obj[key];
  if (typeof raw !== 'string') {
    throw new InvalidRequest(path, '必须是 date-time 字符串');
  }
  if (!DATE_TIME_RE.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw new InvalidRequest(path, '必须是带时区偏移的合法 RFC3339 时间');
  }
  return raw;
}

function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function parseOrThrow(raw: unknown): MoldRetireRequest {
  const root = asObject(raw, '$');
  assertOnlyKeys(
    root,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'approvalRef', 'dependencySnapshotId', 'payload'],
    '$',
  );

  if (root['schemaVersion'] !== SUPPORTED_SCHEMA_VERSION) {
    throw new InvalidRequest('schemaVersion', `必须等于 ${SUPPORTED_SCHEMA_VERSION}`);
  }

  const idempotencyKey = requireString(root, 'idempotencyKey', '$', 1, 128);
  const businessDate = requireString(root, 'businessDate', '$', 1, 32);
  if (!isIsoDate(businessDate)) {
    throw new InvalidRequest('businessDate', '必须是合法的 YYYY-MM-DD 日期');
  }
  const reason = requireString(root, 'reason', '$', 1, 2000);
  const approvalRef = requireUuid(root, 'approvalRef', '$');

  const payloadRaw = asObject(root['payload'], 'payload');
  assertOnlyKeys(
    payloadRaw,
    ['mold', 'impactSnapshotId', 'disposalEvidenceRevisionIds', 'retirementPolicyRevisionId', 'retiredAt'],
    'payload',
  );

  const moldRaw = asObject(payloadRaw['mold'], 'payload.mold');
  assertOnlyKeys(moldRaw, ['id', 'expectedVersion'], 'payload.mold');
  const moldId = requireUuid(moldRaw, 'id', 'payload.mold');
  const expectedVersion = requirePositiveInteger(moldRaw, 'expectedVersion', 'payload.mold');

  const impactSnapshotId = requireUuid(payloadRaw, 'impactSnapshotId', 'payload');
  const disposalEvidenceRevisionIds = requireUuidArray(
    payloadRaw,
    'disposalEvidenceRevisionIds',
    'payload',
    1,
    500,
  );
  const retirementPolicyRevisionId = requireUuid(payloadRaw, 'retirementPolicyRevisionId', 'payload');
  const retiredAt = requireDateTime(payloadRaw, 'retiredAt', 'payload');

  const request: MoldRetireRequest = {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    payload: {
      mold: { id: moldId, expectedVersion },
      impactSnapshotId,
      disposalEvidenceRevisionIds,
      retirementPolicyRevisionId,
      retiredAt,
    },
  };

  const dependencySnapshotId = root['dependencySnapshotId'];
  if (dependencySnapshotId !== undefined) {
    if (typeof dependencySnapshotId !== 'string' || !UUID_RE.test(dependencySnapshotId)) {
      throw new InvalidRequest('dependencySnapshotId', '必须是合法的 UUID');
    }
    request.dependencySnapshotId = dependencySnapshotId;
  }

  return request;
}

export function parseMoldRetireRequest(raw: unknown): ParseMoldRetireRequestResult {
  try {
    return { ok: true, value: parseOrThrow(raw) };
  } catch (err) {
    if (err instanceof InvalidRequest) {
      return {
        ok: false,
        error: { code: 'MOLD_RETIRE_INVALID_ARGUMENT', message: err.message, field: err.field },
      };
    }
    throw err;
  }
}

/* ------------------------------------------------------------- 工具与实现 */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',');
  return `{${body}}`;
}

export function fingerprintRequest(request: MoldRetireRequest): string {
  return createHash('sha256').update(stableStringify(request), 'utf8').digest('hex');
}

function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex');
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function withReplayed(response: MoldRetireResponse, replayed: boolean): MoldRetireResponse {
  return {
    status: response.status,
    receipt: {
      receiptId: response.receipt.receiptId,
      commandCode: response.receipt.commandCode,
      idempotencyKey: response.receipt.idempotencyKey,
      resultKind: response.receipt.resultKind,
      completedAt: response.receipt.completedAt,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((item) => ({ ...item })),
    },
    result: { moldId: response.result.moldId },
  };
}

function buildApprovalInput(request: MoldRetireRequest): ApprovalCheckInput {
  const input: ApprovalCheckInput = { approvalRef: request.approvalRef };
  if (request.dependencySnapshotId !== undefined) {
    input.dependencySnapshotId = request.dependencySnapshotId;
  }
  return input;
}

function buildEvidenceInput(request: MoldRetireRequest): EvidenceCheckInput {
  const input: EvidenceCheckInput = {
    revisionIds: [...request.payload.disposalEvidenceRevisionIds],
    impactSnapshotId: request.payload.impactSnapshotId,
  };
  if (request.dependencySnapshotId !== undefined) {
    input.dependencySnapshotId = request.dependencySnapshotId;
  }
  return input;
}

function buildPolicyInput(request: MoldRetireRequest): PolicyCheckInput {
  const input: PolicyCheckInput = { revisionId: request.payload.retirementPolicyRevisionId };
  if (request.dependencySnapshotId !== undefined) {
    input.dependencySnapshotId = request.dependencySnapshotId;
  }
  return input;
}

/* ----------------------------------------------------------------- 编排 */

export async function moldRetire(raw: unknown, deps: MoldRetireDeps): Promise<MoldRetireResult> {
  const parsed = parseMoldRetireRequest(raw);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  const request = parsed.value;
  const fingerprint = fingerprintRequest(request);

  // 1) 幂等：先查回执，命中即返回原始回执（不重复推进版本）
  const existing = await deps.receipts.findByIdempotencyKey(request.idempotencyKey);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      return {
        ok: false,
        error: {
          code: 'MOLD_RETIRE_IDEMPOTENCY_CONFLICT',
          message: `幂等键 ${request.idempotencyKey} 已被不同载荷使用`,
          field: 'idempotencyKey',
        },
      };
    }
    return { ok: true, value: withReplayed(existing.response, true) };
  }

  // 2) 对象存在性 + 乐观锁
  const mold = await deps.molds.findById(request.payload.mold.id);
  if (!mold) {
    return {
      ok: false,
      error: {
        code: 'MOLD_RETIRE_NOT_FOUND',
        message: `模具不存在: ${request.payload.mold.id}`,
        field: 'payload.mold.id',
      },
    };
  }
  if (mold.version !== request.payload.mold.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'MOLD_RETIRE_VERSION_CONFLICT',
        message: `版本冲突: 期望 ${request.payload.mold.expectedVersion}，实际 ${mold.version}`,
        field: 'payload.mold.expectedVersion',
      },
    };
  }
  if (mold.status !== 'active') {
    return {
      ok: false,
      error: {
        code: 'MOLD_RETIRE_PRECONDITION_FAILED',
        message: `模具当前状态不可报废: ${mold.status}`,
        field: 'payload.mold.id',
      },
    };
  }

  // 3) 跨对象依赖校验：审批身份 -> 证据修订 -> 报废政策
  const approvalCheck = await deps.dependencies.checkApproval(buildApprovalInput(request));
  if (!approvalCheck.ok) {
    return {
      ok: false,
      error: {
        code: 'MOLD_RETIRE_PRECONDITION_FAILED',
        message: `审批身份校验失败: ${approvalCheck.reason}`,
        field: 'approvalRef',
      },
    };
  }

  const evidenceCheck = await deps.dependencies.checkEvidence(buildEvidenceInput(request));
  if (!evidenceCheck.ok) {
    return {
      ok: false,
      error: {
        code: 'MOLD_RETIRE_PRECONDITION_FAILED',
        message: `报废证据校验失败: ${evidenceCheck.reason}`,
        field: 'payload.disposalEvidenceRevisionIds',
      },
    };
  }

  const policyCheck = await deps.dependencies.checkPolicy(buildPolicyInput(request));
  if (!policyCheck.ok) {
    return {
      ok: false,
      error: {
        code: 'MOLD_RETIRE_PRECONDITION_FAILED',
        message: `报废政策校验失败: ${policyCheck.reason}`,
        field: 'payload.retirementPolicyRevisionId',
      },
    };
  }

  // 4) 状态迁移
  const retiredMold: MoldRecord = {
    id: mold.id,
    version: mold.version + 1,
    status: 'retired',
    retiredAt: request.payload.retiredAt,
  };
  await deps.molds.save(retiredMold);

  // 5) 生成全时间稳定的回执并落库
  const nowFn = deps.now ?? (() => new Date());
  const completedAt = nowFn().toISOString();
  const receiptId = deterministicUuid(`${MOLD_RETIRE_COMMAND_CODE}|${request.idempotencyKey}`);

  const response: MoldRetireResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: MOLD_RETIRE_COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'posted',
      completedAt,
      replayed: false,
      affectedObjects: [
        { objectType: 'mold', objectId: retiredMold.id, version: retiredMold.version },
      ],
    },
    result: { moldId: retiredMold.id },
  };

  await deps.receipts.save({
    receiptId,
    idempotencyKey: request.idempotencyKey,
    fingerprint,
    response: withReplayed(response, false),
  });

  return { ok: true, value: response };
}

/* ------------------------------------------------------- 内存实现（测试/本地） */

export function createInMemoryMoldRepository(seed: readonly MoldRecord[] = []): MoldRepository {
  const store = new Map<string, MoldRecord>();
  for (const record of seed) {
    store.set(record.id, { ...record });
  }
  return {
    async findById(id: string): Promise<MoldRecord | undefined> {
      const found = store.get(id);
      return found ? { ...found } : undefined;
    },
    async save(record: MoldRecord): Promise<void> {
      store.set(record.id, { ...record });
    },
  };
}

export function createInMemoryReceiptRepository(): ReceiptRepository {
  const store = new Map<string, StoredReceipt>();
  return {
    async findByIdempotencyKey(idempotencyKey: string): Promise<StoredReceipt | undefined> {
      const found = store.get(idempotencyKey);
      if (!found) return undefined;
      return { ...found, response: withReplayed(found.response, found.response.receipt.replayed) };
    },
    async save(receipt: StoredReceipt): Promise<void> {
      store.set(receipt.idempotencyKey, {
        ...receipt,
        response: withReplayed(receipt.response, receipt.response.receipt.replayed),
      });
    },
  };
}

export interface DependencyGatewayConfig {
  acceptedApprovalRefs?: readonly string[] | undefined;
  acceptedEvidenceIds?: readonly string[] | undefined;
  acceptedPolicyRevisionIds?: readonly string[] | undefined;
}

export function createDependencyGateway(config: DependencyGatewayConfig = {}): RetireDependencyGateway {
  const approvals = config.acceptedApprovalRefs ? new Set(config.acceptedApprovalRefs) : undefined;
  const evidence = config.acceptedEvidenceIds ? new Set(config.acceptedEvidenceIds) : undefined;
  const policies = config.acceptedPolicyRevisionIds ? new Set(config.acceptedPolicyRevisionIds) : undefined;

  return {
    async checkApproval(input: ApprovalCheckInput): Promise<DependencyCheck> {
      if (!approvals) return { ok: true };
      return approvals.has(input.approvalRef)
        ? { ok: true }
        : { ok: false, reason: `审批身份不可用: ${input.approvalRef}` };
    },
    async checkEvidence(input: EvidenceCheckInput): Promise<DependencyCheck> {
      if (!evidence) return { ok: true };
      const missing = input.revisionIds.filter((id) => !evidence.has(id));
      return missing.length === 0
        ? { ok: true }
        : { ok: false, reason: `证据修订不可用或未受权: ${missing.join(',')}` };
    },
    async checkPolicy(input: PolicyCheckInput): Promise<DependencyCheck> {
      if (!policies) return { ok: true };
      return policies.has(input.revisionId)
        ? { ok: true }
        : { ok: false, reason: `报废政策修订不存在: ${input.revisionId}` };
    },
  };
}
