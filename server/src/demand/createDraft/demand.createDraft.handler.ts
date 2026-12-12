/**
 * demand.createDraft —— 客户需求草稿创建（**契约形状**实现）
 *
 * 2026-12-10 定版：本文件替换原先的普通 DTO 实现（tenantId/requesterId/title/priority → DemandDraft）。
 * 原实现的字段与 cloud/contracts 冻结契约完全不同，且从未被引用/未进 manifest，属"两套并行"风险源。
 * 以冻结契约为准（契约只读），照同族 src/order/createDraft/*.handler.ts 的语义重写。
 *
 * **不写任何业务表**：只做入参校验、contentDigest、派生 uuid、内存幂等。
 * demand_request / demand_request_revision 的落库由后续命令负责（是否落库见 Q4 的范围决策）。
 *
 * 错误码：
 *  - DEMAND_CREATE_DRAFT_INVALID_REQUEST       入参不满足冻结的 request schema
 *  - DEMAND_CREATE_DRAFT_IDEMPOTENCY_CONFLICT  同一幂等键被复用于不同载荷
 *
 * 契约来源（冻结、只读）：
 *   cloud/contracts/schemas/demand.createDraft.request.schema.json
 *   cloud/contracts/schemas/demand.createDraft.response.schema.json
 */
import { createHash } from 'node:crypto';

export const DEMAND_CREATE_DRAFT_SCHEMA_VERSION = 'u22-sales-engineering-plan.design.1' as const;
export const DEMAND_CREATE_DRAFT_COMMAND_CODE = 'demand.createDraft' as const;
export const DEMAND_CREATE_DRAFT_CONTENT_CONTRACT_CODE = 'chain436-draft-content/demand.1' as const;

export type DocumentRef = Readonly<Record<string, unknown>>;

export interface DemandCreateDraftRequest {
  readonly schemaVersion: typeof DEMAND_CREATE_DRAFT_SCHEMA_VERSION;
  readonly commandCode: typeof DEMAND_CREATE_DRAFT_COMMAND_CODE;
  readonly businessIntent: DocumentRef;
  readonly source: DocumentRef;
  readonly guard: DocumentRef;
  readonly nativeRequest: DocumentRef;
}

export interface DemandCreateDraftDraftContent {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly contentSchemaRevisionId: string;
  readonly contentDigest: string;
  readonly contentContractCode: typeof DEMAND_CREATE_DRAFT_CONTENT_CONTRACT_CODE;
  readonly lineCodecRegistry: DocumentRef;
}

export interface DemandCreateDraftResponse {
  readonly schemaVersion: typeof DEMAND_CREATE_DRAFT_SCHEMA_VERSION;
  readonly commandCode: typeof DEMAND_CREATE_DRAFT_COMMAND_CODE;
  readonly nativeResponse: DocumentRef;
  readonly sourceUsed: DocumentRef;
  readonly effectDecision: 'allowed_domain_effect';
  readonly diagnostic: DocumentRef | null;
  readonly draftContent: DemandCreateDraftDraftContent;
}

export type DemandCreateDraftErrorCode =
  | 'DEMAND_CREATE_DRAFT_INVALID_REQUEST'
  | 'DEMAND_CREATE_DRAFT_IDEMPOTENCY_CONFLICT';

export interface DemandCreateDraftError {
  readonly code: DemandCreateDraftErrorCode;
  readonly message: string;
  readonly path: string;
}

/* ------------------------------------------------------------------ 校验层 */

const REQUEST_ALLOWED_KEYS: readonly string[] = [
  'schemaVersion',
  'commandCode',
  'businessIntent',
  'source',
  'guard',
  'nativeRequest',
];

const IDEMPOTENCY_FIELD_NAMES: readonly string[] = ['idempotencyKey', 'requestId', 'clientRequestId'];

class DemandCreateDraftValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'DemandCreateDraftValidationError';
    this.path = path;
  }
}

function fail(path: string, message: string): never {
  throw new DemandCreateDraftValidationError(path, message);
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

function assertConstString(
  source: Record<string, unknown>,
  key: string,
  expected: string,
  path: string,
): void {
  const value = requireKey(source, key, path);
  if (typeof value !== 'string') {
    fail(path, 'must be a string');
  }
  if (value !== expected) {
    fail(path, `must equal "${expected}"`);
  }
}

function validateDocumentRef(value: unknown, path: string): DocumentRef {
  const object = assertPlainObject(value, path);
  const entries = Object.entries(object);
  if (entries.length === 0) {
    fail(path, 'must be a non-empty document reference');
  }
  const copy: Record<string, unknown> = {};
  for (const [key, entryValue] of entries) {
    if (entryValue === undefined) {
      fail(`${path}.${key}`, 'must not be undefined');
    }
    copy[key] = entryValue;
  }
  return Object.freeze(copy);
}

function validateNativeRequest(value: unknown, path: string): DocumentRef {
  const object = assertPlainObject(value, path);
  const copy: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(object)) {
    if (entryValue === undefined) {
      fail(`${path}.${key}`, 'must not be undefined');
    }
    copy[key] = entryValue;
  }
  for (const fieldName of IDEMPOTENCY_FIELD_NAMES) {
    const candidate = copy[fieldName];
    if (candidate === undefined) continue;
    if (typeof candidate !== 'string') {
      fail(`${path}.${fieldName}`, 'must be a string');
    }
    if (candidate.trim().length === 0) {
      fail(`${path}.${fieldName}`, 'must be a non-empty string');
    }
    if (candidate.length > 200) {
      fail(`${path}.${fieldName}`, 'must be at most 200 characters');
    }
  }
  return Object.freeze(copy);
}

export function validateDemandCreateDraftRequest(raw: unknown): DemandCreateDraftRequest {
  const body = assertPlainObject(raw, '$');
  for (const key of Object.keys(body)) {
    if (!REQUEST_ALLOWED_KEYS.includes(key)) {
      fail(`$.${key}`, 'is not allowed (additionalProperties: false)');
    }
  }
  assertConstString(body, 'schemaVersion', DEMAND_CREATE_DRAFT_SCHEMA_VERSION, '$.schemaVersion');
  assertConstString(body, 'commandCode', DEMAND_CREATE_DRAFT_COMMAND_CODE, '$.commandCode');
  const businessIntent = validateDocumentRef(
    requireKey(body, 'businessIntent', '$.businessIntent'),
    '$.businessIntent',
  );
  const source = validateDocumentRef(requireKey(body, 'source', '$.source'), '$.source');
  const guard = validateDocumentRef(requireKey(body, 'guard', '$.guard'), '$.guard');
  const nativeRequest = validateNativeRequest(
    requireKey(body, 'nativeRequest', '$.nativeRequest'),
    '$.nativeRequest',
  );
  return Object.freeze({
    schemaVersion: DEMAND_CREATE_DRAFT_SCHEMA_VERSION,
    commandCode: DEMAND_CREATE_DRAFT_COMMAND_CODE,
    businessIntent,
    source,
    guard,
    nativeRequest,
  });
}

/* ------------------------------------------------------------------ 业务层 */

export function canonicalStringify(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error('canonicalStringify: non-finite number is not supported');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalStringify(item))).join(',')}]`;
  }
  if (type === 'object') {
    const object = value as Record<string, unknown>;
    const entries = Object.entries(object)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalStringify(entryValue)}`)
      .join(',')}}`;
  }
  throw new Error(`canonicalStringify: unsupported value type "${type}"`);
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(canonicalStringify(value), 'utf8').digest('hex');
}

export function computeContentDigest(request: DemandCreateDraftRequest): string {
  return sha256Hex({
    businessIntent: request.businessIntent,
    contentContractCode: DEMAND_CREATE_DRAFT_CONTENT_CONTRACT_CODE,
    guard: request.guard,
    nativeRequest: request.nativeRequest,
    source: request.source,
  });
}

export function computePayloadDigest(request: DemandCreateDraftRequest): string {
  return sha256Hex({
    businessIntent: request.businessIntent,
    commandCode: request.commandCode,
    guard: request.guard,
    nativeRequest: request.nativeRequest,
    schemaVersion: request.schemaVersion,
    source: request.source,
  });
}

function deriveUuid(digestHex: string, salt: string): string {
  const hex = createHash('sha256').update(`${salt}:${digestHex}`, 'utf8').digest('hex');
  const variantNibble = ((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variantNibble}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function buildDraftContent(contentDigest: string): DemandCreateDraftDraftContent {
  return Object.freeze({
    draftId: deriveUuid(contentDigest, 'draft-id'),
    draftRevisionId: deriveUuid(contentDigest, 'draft-revision-id'),
    contentSchemaRevisionId: deriveUuid(contentDigest, 'content-schema-revision-id'),
    contentDigest,
    contentContractCode: DEMAND_CREATE_DRAFT_CONTENT_CONTRACT_CODE,
    lineCodecRegistry: Object.freeze({
      refId: 'urn:mrpmes:chain436:line-codec-registry:demand.1',
      refType: 'lineCodecRegistry',
      schemaVersion: DEMAND_CREATE_DRAFT_SCHEMA_VERSION,
    }),
  });
}

function buildNativeResponse(draftContent: DemandCreateDraftDraftContent): DocumentRef {
  return Object.freeze({
    status: 'DRAFT_CREATED',
    draftId: draftContent.draftId,
    draftRevisionId: draftContent.draftRevisionId,
    contentDigest: draftContent.contentDigest,
  });
}

export function buildDemandCreateDraftResponse(
  request: DemandCreateDraftRequest,
): DemandCreateDraftResponse {
  const contentDigest = computeContentDigest(request);
  const draftContent = buildDraftContent(contentDigest);
  return Object.freeze({
    schemaVersion: DEMAND_CREATE_DRAFT_SCHEMA_VERSION,
    commandCode: DEMAND_CREATE_DRAFT_COMMAND_CODE,
    nativeResponse: buildNativeResponse(draftContent),
    sourceUsed: request.source,
    effectDecision: 'allowed_domain_effect' as const,
    diagnostic: null,
    draftContent,
  });
}

export function resolveIdempotencyKey(nativeRequest: DocumentRef, payloadDigest: string): string {
  for (const fieldName of IDEMPOTENCY_FIELD_NAMES) {
    const candidate = nativeRequest[fieldName];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return `client:${fieldName}:${candidate}`;
    }
  }
  return `content:${payloadDigest}`;
}

/* ------------------------------------------------------------------ 数据访问层（内存幂等表，不落业务表） */

export interface DemandCreateDraftStoredEntry {
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly response: DemandCreateDraftResponse;
  hits: number;
}

export class DemandCreateDraftRepo {
  private readonly entries = new Map<string, DemandCreateDraftStoredEntry>();

  find(idempotencyKey: string): DemandCreateDraftStoredEntry | undefined {
    return this.entries.get(idempotencyKey);
  }

  save(entry: DemandCreateDraftStoredEntry): void {
    this.entries.set(entry.idempotencyKey, entry);
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

const defaultRepo = new DemandCreateDraftRepo();

export function resetDemandCreateDraftStore(): void {
  defaultRepo.clear();
}

/* ------------------------------------------------------------------ handler 编排 */

export interface DemandCreateDraftDeps {
  readonly repo?: DemandCreateDraftRepo;
}

export interface DemandCreateDraftOutcome {
  readonly response: DemandCreateDraftResponse;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly replayed: boolean;
}

export type DemandCreateDraftResult =
  | { readonly ok: true; readonly value: DemandCreateDraftOutcome }
  | { readonly ok: false; readonly error: DemandCreateDraftError };

function invalidRequest(error: DemandCreateDraftValidationError): DemandCreateDraftResult {
  return {
    ok: false,
    error: {
      code: 'DEMAND_CREATE_DRAFT_INVALID_REQUEST',
      message: error.message,
      path: error.path,
    },
  };
}

export async function handleDemandCreateDraft(
  raw: unknown,
  deps: DemandCreateDraftDeps = {},
): Promise<DemandCreateDraftResult> {
  let request: DemandCreateDraftRequest;
  try {
    request = validateDemandCreateDraftRequest(raw);
  } catch (error) {
    if (error instanceof DemandCreateDraftValidationError) {
      return invalidRequest(error);
    }
    throw error;
  }

  const repo = deps.repo ?? defaultRepo;
  const payloadDigest = computePayloadDigest(request);
  const idempotencyKey = resolveIdempotencyKey(request.nativeRequest, payloadDigest);

  const existing = repo.find(idempotencyKey);
  if (existing !== undefined) {
    if (existing.payloadDigest !== payloadDigest) {
      return {
        ok: false,
        error: {
          code: 'DEMAND_CREATE_DRAFT_IDEMPOTENCY_CONFLICT',
          message: `idempotency key "${idempotencyKey}" was already used by a different payload`,
          path: '$.nativeRequest',
        },
      };
    }
    existing.hits += 1;
    return {
      ok: true,
      value: { response: existing.response, idempotencyKey, payloadDigest, replayed: true },
    };
  }

  const response = buildDemandCreateDraftResponse(request);
  repo.save({ idempotencyKey, payloadDigest, response, hits: 1 });
  return { ok: true, value: { response, idempotencyKey, payloadDigest, replayed: false } };
}

export function createDemandCreateDraftHandler(deps: DemandCreateDraftDeps = {}) {
  return (raw: unknown): Promise<DemandCreateDraftResult> => handleDemandCreateDraft(raw, deps);
}
