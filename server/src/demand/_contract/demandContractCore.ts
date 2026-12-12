/**
 * demandContractCore —— demand.* 命令族共用的契约原语（2026-12-10）
 *
 * 为什么抽出来：demand.createDraft / reviseDraft / importPreview / authorizeDraft 四条命令的
 * **request 契约完全一致**（六段：schemaVersion / commandCode / businessIntent / source / guard / nativeRequest），
 * 差异只在 commandCode、contentContractCode 与 nativeResponse 的内容。四份复制粘贴的校验器
 * 迟早会漂移（本项目吃过「两套实现字段不一致」的亏），所以校验/摘要/幂等只留一份。
 *
 * 边界：这里**不写任何业务表**。demand_request / sales_order 的落库由后续命令负责。
 */
import { createHash } from 'node:crypto';

export const CHAIN_SCHEMA_VERSION = 'u22-sales-engineering-plan.design.1' as const;

export type DocumentRef = Readonly<Record<string, unknown>>;

export interface ContractRequest {
  readonly schemaVersion: typeof CHAIN_SCHEMA_VERSION;
  readonly commandCode: string;
  readonly businessIntent: DocumentRef;
  readonly source: DocumentRef;
  readonly guard: DocumentRef;
  readonly nativeRequest: DocumentRef;
}

const REQUEST_ALLOWED_KEYS: readonly string[] = [
  'schemaVersion',
  'commandCode',
  'businessIntent',
  'source',
  'guard',
  'nativeRequest',
];

export const IDEMPOTENCY_FIELD_NAMES: readonly string[] = ['idempotencyKey', 'requestId', 'clientRequestId'];

export class ContractValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'ContractValidationError';
    this.path = path;
  }
}

function fail(path: string, message: string): never {
  throw new ContractValidationError(path, message);
}

function assertPlainObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function requireKey(source: Record<string, unknown>, key: string, path: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(source, key)) {
    fail(path, 'is required');
  }
  return source[key];
}

function assertConstString(source: Record<string, unknown>, key: string, expected: string, path: string): void {
  const value = requireKey(source, key, path);
  if (typeof value !== 'string') fail(path, 'must be a string');
  if (value !== expected) fail(path, `must equal "${expected}"`);
}

function validateDocumentRef(value: unknown, path: string): DocumentRef {
  const object = assertPlainObject(value, path);
  const entries = Object.entries(object);
  if (entries.length === 0) fail(path, 'must be a non-empty document reference');
  const copy: Record<string, unknown> = {};
  for (const [key, entryValue] of entries) {
    if (entryValue === undefined) fail(`${path}.${key}`, 'must not be undefined');
    copy[key] = entryValue;
  }
  return Object.freeze(copy);
}

function validateNativeRequest(value: unknown, path: string): DocumentRef {
  const object = assertPlainObject(value, path);
  const copy: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(object)) {
    if (entryValue === undefined) fail(`${path}.${key}`, 'must not be undefined');
    copy[key] = entryValue;
  }
  for (const fieldName of IDEMPOTENCY_FIELD_NAMES) {
    const candidate = copy[fieldName];
    if (candidate === undefined) continue;
    if (typeof candidate !== 'string') fail(`${path}.${fieldName}`, 'must be a string');
    if (candidate.trim().length === 0) fail(`${path}.${fieldName}`, 'must be a non-empty string');
    if (candidate.length > 200) fail(`${path}.${fieldName}`, 'must be at most 200 characters');
  }
  return Object.freeze(copy);
}

/** 六段入参校验：未知字段拒绝、commandCode 必须匹配、三处 document.ref 非空、幂等键合法。 */
export function validateContractRequest(raw: unknown, commandCode: string): ContractRequest {
  const body = assertPlainObject(raw, '$');
  for (const key of Object.keys(body)) {
    if (!REQUEST_ALLOWED_KEYS.includes(key)) {
      fail(`$.${key}`, 'is not allowed (additionalProperties: false)');
    }
  }
  assertConstString(body, 'schemaVersion', CHAIN_SCHEMA_VERSION, '$.schemaVersion');
  assertConstString(body, 'commandCode', commandCode, '$.commandCode');
  return Object.freeze({
    schemaVersion: CHAIN_SCHEMA_VERSION,
    commandCode,
    businessIntent: validateDocumentRef(requireKey(body, 'businessIntent', '$.businessIntent'), '$.businessIntent'),
    source: validateDocumentRef(requireKey(body, 'source', '$.source'), '$.source'),
    guard: validateDocumentRef(requireKey(body, 'guard', '$.guard'), '$.guard'),
    nativeRequest: validateNativeRequest(requireKey(body, 'nativeRequest', '$.nativeRequest'), '$.nativeRequest'),
  });
}

/** 键排序后的稳定序列化：同一业务内容必须得到同一摘要。 */
export function canonicalStringify(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value as number)) throw new Error('canonicalStringify: non-finite number is not supported');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalStringify(item))).join(',')}]`;
  }
  if (type === 'object') {
    const object = value as Record<string, unknown>;
    const entries = Object.entries(object)
      .filter(([, v]) => v !== undefined)
      .sort(([l], [r]) => (l < r ? -1 : l > r ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
  }
  throw new Error(`canonicalStringify: unsupported value type "${type}"`);
}

export function sha256Hex(value: unknown): string {
  return createHash('sha256').update(canonicalStringify(value), 'utf8').digest('hex');
}

/** 内容摘要：进入 draftContent.contentDigest，内容变了摘要就变。 */
export function computeContentDigest(request: ContractRequest, contentContractCode: string): string {
  return sha256Hex({
    businessIntent: request.businessIntent,
    contentContractCode,
    guard: request.guard,
    nativeRequest: request.nativeRequest,
    source: request.source,
  });
}

/** 载荷摘要：用于幂等判定（含 commandCode 与 schemaVersion）。 */
export function computePayloadDigest(request: ContractRequest): string {
  return sha256Hex({
    businessIntent: request.businessIntent,
    commandCode: request.commandCode,
    guard: request.guard,
    nativeRequest: request.nativeRequest,
    schemaVersion: request.schemaVersion,
    source: request.source,
  });
}

/** 由摘要派生 uuid v4 形态标识：同样内容得到同样 id，便于幂等重放。 */
export function deriveUuid(digestHex: string, salt: string): string {
  const hex = createHash('sha256').update(`${salt}:${digestHex}`, 'utf8').digest('hex');
  const variant = ((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/** 幂等键：优先用调用方给的幂等字段，否则退到内容摘要。 */
export function resolveIdempotencyKey(nativeRequest: DocumentRef, payloadDigest: string): string {
  for (const fieldName of IDEMPOTENCY_FIELD_NAMES) {
    const candidate = nativeRequest[fieldName];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return `client:${fieldName}:${candidate}`;
    }
  }
  return `content:${payloadDigest}`;
}

/* ------------------------------------------------------------------ 内存幂等表 */

export interface StoredEntry<TResponse> {
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly response: TResponse;
  hits: number;
}

export class MemoryIdempotencyRepo<TResponse> {
  private readonly entries = new Map<string, StoredEntry<TResponse>>();

  find(key: string): StoredEntry<TResponse> | undefined {
    return this.entries.get(key);
  }

  save(entry: StoredEntry<TResponse>): void {
    this.entries.set(entry.idempotencyKey, entry);
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface ContractError {
  readonly code: string;
  readonly message: string;
  readonly path: string;
}

export type ContractResult<TOutcome> =
  | { readonly ok: true; readonly value: TOutcome }
  | { readonly ok: false; readonly error: ContractError };
