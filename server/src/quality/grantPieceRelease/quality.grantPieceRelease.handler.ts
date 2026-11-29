/**
 * quality.grantPieceRelease
 *
 * Handler + service + in-memory repo for the piece release grant command.
 * Input validation and error codes are explicit; idempotency is enforced by
 * replaying the stored result for the same key and payload fingerprint.
 */

export const API_ID = 'quality.grantPieceRelease' as const;
export const SCHEMA_VERSION = 'mes.piece-logical.design.442.1' as const;
export const ACTION_VARIANT_KEY = 'AV436-9f41cb4c85fc8c6c67b9' as const;
export const COMMAND_CODE = 'quality.grantPieceRelease' as const;

export interface GrantPieceReleaseBusiness {
  pieceId: string;
  workOrderNo: string;
  lineCode: string;
  releasedBy: string;
  releasedAt?: string;
  reason?: string;
  quantity?: number;
}

export interface GrantPieceReleaseCommand {
  schemaVersion: typeof SCHEMA_VERSION;
  actionVariantKey: typeof ACTION_VARIANT_KEY;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  business: GrantPieceReleaseBusiness;
}

export interface GrantPieceReleaseResult {
  grantId: string;
  pieceId: string;
  workOrderNo: string;
  lineCode: string;
  releasedBy: string;
  status: 'RELEASED';
  releasedAt: string;
  quantity: number | null;
  duplicate: boolean;
}

export type GrantPieceReleaseErrorCode = 'INVALID_REQUEST' | 'IDEMPOTENCY_CONFLICT';

export type GrantPieceReleaseResponse =
  | { ok: true; code: 'OK'; data: GrantPieceReleaseResult }
  | { ok: false; code: GrantPieceReleaseErrorCode; message: string; field?: string };

type ValidationFailure = {
  ok: false;
  code: 'INVALID_REQUEST';
  message: string;
  field?: string;
};

type ValidationSuccess = { ok: true; value: GrantPieceReleaseCommand };
type ValidationResult = ValidationSuccess | ValidationFailure;
type BusinessValidationResult = { ok: true; value: GrantPieceReleaseBusiness } | ValidationFailure;
type StringReadResult = { ok: true; value: string } | ValidationFailure;

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'actionVariantKey',
  'commandCode',
  'idempotencyKey',
  'business',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string, field?: string): ValidationFailure {
  return {
    ok: false,
    code: 'INVALID_REQUEST',
    message,
    ...(field !== undefined ? { field } : {}),
  };
}

function readRequiredString(
  source: Record<string, unknown>,
  key: string,
  maxLength: number,
): StringReadResult {
  const raw = source[key];
  if (typeof raw !== 'string') {
    return fail(`business.${key} must be a string`, `business.${key}`);
  }
  const value = raw.trim();
  if (value.length === 0) {
    return fail(`business.${key} must not be empty`, `business.${key}`);
  }
  if (value.length > maxLength) {
    return fail(`business.${key} exceeds max length ${maxLength}`, `business.${key}`);
  }
  return { ok: true, value };
}

function validateBusiness(source: Record<string, unknown>): BusinessValidationResult {
  const pieceId = readRequiredString(source, 'pieceId', 64);
  if (!pieceId.ok) return pieceId;
  const workOrderNo = readRequiredString(source, 'workOrderNo', 64);
  if (!workOrderNo.ok) return workOrderNo;
  const lineCode = readRequiredString(source, 'lineCode', 32);
  if (!lineCode.ok) return lineCode;
  const releasedBy = readRequiredString(source, 'releasedBy', 64);
  if (!releasedBy.ok) return releasedBy;

  let releasedAt: string | undefined;
  const releasedAtRaw = source.releasedAt;
  if (releasedAtRaw !== undefined) {
    if (typeof releasedAtRaw !== 'string') {
      return fail('business.releasedAt must be a string', 'business.releasedAt');
    }
    if (Number.isNaN(Date.parse(releasedAtRaw))) {
      return fail('business.releasedAt must be an ISO-8601 timestamp', 'business.releasedAt');
    }
    releasedAt = releasedAtRaw;
  }

  let reason: string | undefined;
  const reasonRaw = source.reason;
  if (reasonRaw !== undefined) {
    if (typeof reasonRaw !== 'string') {
      return fail('business.reason must be a string', 'business.reason');
    }
    const trimmedReason = reasonRaw.trim();
    if (trimmedReason.length === 0) {
      return fail('business.reason must not be empty', 'business.reason');
    }
    if (trimmedReason.length > 512) {
      return fail('business.reason exceeds max length 512', 'business.reason');
    }
    reason = trimmedReason;
  }

  let quantity: number | undefined;
  const quantityRaw = source.quantity;
  if (quantityRaw !== undefined) {
    if (typeof quantityRaw !== 'number' || !Number.isFinite(quantityRaw) || quantityRaw <= 0) {
      return fail('business.quantity must be a positive number', 'business.quantity');
    }
    quantity = quantityRaw;
  }

  const value: GrantPieceReleaseBusiness = {
    pieceId: pieceId.value,
    workOrderNo: workOrderNo.value,
    lineCode: lineCode.value,
    releasedBy: releasedBy.value,
  };
  if (releasedAt !== undefined) value.releasedAt = releasedAt;
  if (reason !== undefined) value.reason = reason;
  if (quantity !== undefined) value.quantity = quantity;
  return { ok: true, value };
}

function validateRequest(raw: unknown): ValidationResult {
  if (!isRecord(raw)) {
    return fail('request body must be a JSON object');
  }

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return fail(`unknown field: ${key}`, key);
    }
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return fail('schemaVersion is not supported', 'schemaVersion');
  }
  if (raw.actionVariantKey !== ACTION_VARIANT_KEY) {
    return fail('actionVariantKey is not supported', 'actionVariantKey');
  }
  if (raw.commandCode !== COMMAND_CODE) {
    return fail('commandCode is not supported', 'commandCode');
  }

  const idempotencyKey = raw.idempotencyKey;
  if (typeof idempotencyKey !== 'string') {
    return fail('idempotencyKey must be a string', 'idempotencyKey');
  }
  if (idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    return fail('idempotencyKey must have length between 1 and 128', 'idempotencyKey');
  }

  const businessRaw = raw.business;
  if (!isRecord(businessRaw)) {
    return fail('business must be an object', 'business');
  }
  const business = validateBusiness(businessRaw);
  if (!business.ok) return business;

  const value: GrantPieceReleaseCommand = {
    schemaVersion: SCHEMA_VERSION,
    actionVariantKey: ACTION_VARIANT_KEY,
    commandCode: COMMAND_CODE,
    idempotencyKey,
    business: business.value,
  };
  return { ok: true, value };
}

function fingerprintBusiness(business: GrantPieceReleaseBusiness): string {
  return JSON.stringify([
    business.pieceId,
    business.workOrderNo,
    business.lineCode,
    business.releasedBy,
    business.releasedAt ?? null,
    business.reason ?? null,
    business.quantity ?? null,
  ]);
}

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function buildGrantId(command: GrantPieceReleaseCommand): string {
  const seed = `${command.idempotencyKey}|${command.business.pieceId}|${command.business.workOrderNo}`;
  return `GPR-${fnv1a(seed).toString(16).padStart(8, '0')}`;
}

function buildResult(command: GrantPieceReleaseCommand): GrantPieceReleaseResult {
  return {
    grantId: buildGrantId(command),
    pieceId: command.business.pieceId,
    workOrderNo: command.business.workOrderNo,
    lineCode: command.business.lineCode,
    releasedBy: command.business.releasedBy,
    status: 'RELEASED',
    releasedAt: command.business.releasedAt ?? new Date().toISOString(),
    quantity: command.business.quantity ?? null,
    duplicate: false,
  };
}

interface StoredGrant {
  fingerprint: string;
  result: GrantPieceReleaseResult;
}

/**
 * 存储端口（M3 a-02，2026-11-29）。
 *
 * 原来这里是「模块级 `const repo = new XxxRepo()` + 同步 Map」：没有注入点，
 * 通用 adapter 接不上，PG 化只能改 handler 本身。抽成异步接口后：
 *   · 生产：registry 注入 `createJsonRepo(...)` 的代理
 *   · 测试/单进程：默认用内置内存实现（行为与原来完全一致）
 * 语义一字未改：同 key + 同指纹 → duplicate；同 key + 不同指纹 → IDEMPOTENCY_CONFLICT。
 */
export interface GrantPieceReleaseStore {
  find(idempotencyKey: string): Promise<StoredGrant | undefined>;
  save(idempotencyKey: string, stored: StoredGrant): Promise<void>;
}

export class InMemoryGrantPieceReleaseStore implements GrantPieceReleaseStore {
  private readonly byIdempotencyKey = new Map<string, StoredGrant>();

  async find(idempotencyKey: string): Promise<StoredGrant | undefined> {
    return this.byIdempotencyKey.get(idempotencyKey);
  }

  async save(idempotencyKey: string, stored: StoredGrant): Promise<void> {
    this.byIdempotencyKey.set(idempotencyKey, stored);
  }

  clear(): void {
    this.byIdempotencyKey.clear();
  }

  size(): number {
    return this.byIdempotencyKey.size;
  }
}

/** 兼容旧测试与单进程默认实现。 */
const defaultStore = new InMemoryGrantPieceReleaseStore();

export function resetGrantPieceReleaseRepo(): void {
  defaultStore.clear();
}

export function grantPieceReleaseRepoSize(): number {
  return defaultStore.size();
}

export interface GrantPieceReleaseDeps {
  /** 不传 = 用内置内存实现（与 M2 行为一致）。 */
  readonly store?: GrantPieceReleaseStore;
}

export async function handleGrantPieceRelease(
  raw: unknown,
  deps: GrantPieceReleaseDeps = {},
): Promise<GrantPieceReleaseResponse> {
  const store = deps.store ?? defaultStore;
  const validation = validateRequest(raw);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code,
      message: validation.message,
      ...(validation.field !== undefined ? { field: validation.field } : {}),
    };
  }

  const command = validation.value;
  const fingerprint = fingerprintBusiness(command.business);
  const existing = await store.find(command.idempotencyKey);

  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey was already used with a different business payload',
        field: 'idempotencyKey',
      };
    }
    return { ok: true, code: 'OK', data: { ...existing.result, duplicate: true } };
  }

  const result = buildResult(command);
  await store.save(command.idempotencyKey, { fingerprint, result });
  return { ok: true, code: 'OK', data: result };
}

export const grantPieceReleaseHandler = handleGrantPieceRelease;
