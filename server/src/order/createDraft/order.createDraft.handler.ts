/**
 * order.createDraft — handler（入参校验 + 编排）/ service（业务）/ repo（内存幂等表）合并实现。
 *
 * 错误码：
 *  - ORDER_CREATE_DRAFT_INVALID_REQUEST       入参不满足冻结的 request schema
 *  - ORDER_CREATE_DRAFT_IDEMPOTENCY_CONFLICT  同一幂等键被复用于不同载荷
 *
 * 契约来源（冻结、只读）：
 *   cloud/contracts/schemas/order.createDraft.request.schema.json
 *   cloud/contracts/schemas/order.createDraft.response.schema.json
 */
import { createHash } from 'node:crypto';

export const ORDER_CREATE_DRAFT_SCHEMA_VERSION = 'u22-sales-engineering-plan.design.1' as const;
export const ORDER_CREATE_DRAFT_COMMAND_CODE = 'order.createDraft' as const;
export const ORDER_CREATE_DRAFT_CONTENT_CONTRACT_CODE = 'chain436-draft-content/order.1' as const;

export type DocumentRef = Readonly<Record<string, unknown>>;

export interface OrderCreateDraftRequest {
  readonly schemaVersion: typeof ORDER_CREATE_DRAFT_SCHEMA_VERSION;
  readonly commandCode: typeof ORDER_CREATE_DRAFT_COMMAND_CODE;
  readonly businessIntent: DocumentRef;
  readonly source: DocumentRef;
  readonly guard: DocumentRef;
  readonly nativeRequest: DocumentRef;
}

export interface OrderCreateDraftDraftContent {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly contentSchemaRevisionId: string;
  readonly contentDigest: string;
  readonly contentContractCode: typeof ORDER_CREATE_DRAFT_CONTENT_CONTRACT_CODE;
  readonly lineCodecRegistry: DocumentRef;
}

export interface OrderCreateDraftResponse {
  readonly schemaVersion: typeof ORDER_CREATE_DRAFT_SCHEMA_VERSION;
  readonly commandCode: typeof ORDER_CREATE_DRAFT_COMMAND_CODE;
  readonly nativeResponse: DocumentRef;
  readonly sourceUsed: DocumentRef;
  readonly effectDecision: 'allowed_domain_effect';
  readonly diagnostic: DocumentRef | null;
  readonly draftContent: OrderCreateDraftDraftContent;
}

export type OrderCreateDraftErrorCode =
  | 'ORDER_CREATE_DRAFT_INVALID_REQUEST'
  | 'ORDER_CREATE_DRAFT_IDEMPOTENCY_CONFLICT';

export interface OrderCreateDraftError {
  readonly code: OrderCreateDraftErrorCode;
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

class OrderCreateDraftValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'OrderCreateDraftValidationError';
    this.path = path;
  }
}

function fail(path: string, message: string): never {
  throw new OrderCreateDraftValidationError(path, message);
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
    if (candidate === undefined) {
      continue;
    }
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

export function validateOrderCreateDraftRequest(raw: unknown): OrderCreateDraftRequest {
  const body = assertPlainObject(raw, '$');
  for (const key of Object.keys(body)) {
    if (!REQUEST_ALLOWED_KEYS.includes(key)) {
      fail(`$.${key}`, 'is not allowed (additionalProperties: false)');
    }
  }
  assertConstString(body, 'schemaVersion', ORDER_CREATE_DRAFT_SCHEMA_VERSION, '$.schemaVersion');
  assertConstString(body, 'commandCode', ORDER_CREATE_DRAFT_COMMAND_CODE, '$.commandCode');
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
    schemaVersion: ORDER_CREATE_DRAFT_SCHEMA_VERSION,
    commandCode: ORDER_CREATE_DRAFT_COMMAND_CODE,
    businessIntent,
    source,
    guard,
    nativeRequest,
  });
}

/* ------------------------------------------------------------------ 业务层 */

export function canonicalStringify(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  const type = typeof value;
  if (type === 'string' || type === 'boolean') {
    return JSON.stringify(value);
  }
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

export function computeContentDigest(request: OrderCreateDraftRequest): string {
  return sha256Hex({
    businessIntent: request.businessIntent,
    contentContractCode: ORDER_CREATE_DRAFT_CONTENT_CONTRACT_CODE,
    guard: request.guard,
    nativeRequest: request.nativeRequest,
    source: request.source,
  });
}

export function computePayloadDigest(request: OrderCreateDraftRequest): string {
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

function buildDraftContent(contentDigest: string): OrderCreateDraftDraftContent {
  return Object.freeze({
    draftId: deriveUuid(contentDigest, 'draft-id'),
    draftRevisionId: deriveUuid(contentDigest, 'draft-revision-id'),
    contentSchemaRevisionId: deriveUuid(contentDigest, 'content-schema-revision-id'),
    contentDigest,
    contentContractCode: ORDER_CREATE_DRAFT_CONTENT_CONTRACT_CODE,
    lineCodecRegistry: Object.freeze({
      refId: 'urn:mrpmes:chain436:line-codec-registry:order.1',
      refType: 'lineCodecRegistry',
      schemaVersion: ORDER_CREATE_DRAFT_SCHEMA_VERSION,
    }),
  });
}

function buildNativeResponse(draftContent: OrderCreateDraftDraftContent): DocumentRef {
  return Object.freeze({
    status: 'DRAFT_CREATED',
    draftId: draftContent.draftId,
    draftRevisionId: draftContent.draftRevisionId,
    contentDigest: draftContent.contentDigest,
  });
}

export function buildOrderCreateDraftResponse(
  request: OrderCreateDraftRequest,
): OrderCreateDraftResponse {
  const contentDigest = computeContentDigest(request);
  const draftContent = buildDraftContent(contentDigest);
  return Object.freeze({
    schemaVersion: ORDER_CREATE_DRAFT_SCHEMA_VERSION,
    commandCode: ORDER_CREATE_DRAFT_COMMAND_CODE,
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

/* ------------------------------------------------------------------ 数据访问层 */

export interface OrderCreateDraftStoredEntry {
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly response: OrderCreateDraftResponse;
  hits: number;
}

export class OrderCreateDraftRepo {
  private readonly entries = new Map<string, OrderCreateDraftStoredEntry>();

  find(idempotencyKey: string): OrderCreateDraftStoredEntry | undefined {
    return this.entries.get(idempotencyKey);
  }

  save(entry: OrderCreateDraftStoredEntry): void {
    this.entries.set(entry.idempotencyKey, entry);
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

const defaultRepo = new OrderCreateDraftRepo();

export function resetOrderCreateDraftStore(): void {
  defaultRepo.clear();
}

/* ------------------------------------------------------------------ handler 编排 */

export interface OrderCreateDraftDeps {
  readonly repo?: OrderCreateDraftRepo;
}

export interface OrderCreateDraftOutcome {
  readonly response: OrderCreateDraftResponse;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly replayed: boolean;
}

export type OrderCreateDraftResult =
  | { readonly ok: true; readonly value: OrderCreateDraftOutcome }
  | { readonly ok: false; readonly error: OrderCreateDraftError };

function invalidRequest(error: OrderCreateDraftValidationError): OrderCreateDraftResult {
  return {
    ok: false,
    error: {
      code: 'ORDER_CREATE_DRAFT_INVALID_REQUEST',
      message: error.message,
      path: error.path,
    },
  };
}

export async function handleOrderCreateDraft(
  raw: unknown,
  deps: OrderCreateDraftDeps = {},
): Promise<OrderCreateDraftResult> {
  let request: OrderCreateDraftRequest;
  try {
    request = validateOrderCreateDraftRequest(raw);
  } catch (error) {
    if (error instanceof OrderCreateDraftValidationError) {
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
          code: 'ORDER_CREATE_DRAFT_IDEMPOTENCY_CONFLICT',
          message: `idempotency key "${idempotencyKey}" was already used by a different payload`,
          path: '$.nativeRequest',
        },
      };
    }
    existing.hits += 1;
    return {
      ok: true,
      value: {
        response: existing.response,
        idempotencyKey,
        payloadDigest,
        replayed: true,
      },
    };
  }

  const response = buildOrderCreateDraftResponse(request);
  repo.save({ idempotencyKey, payloadDigest, response, hits: 1 });
  return {
    ok: true,
    value: { response, idempotencyKey, payloadDigest, replayed: false },
  };
}

export function createOrderCreateDraftHandler(deps: OrderCreateDraftDeps = {}) {
  return (raw: unknown): Promise<OrderCreateDraftResult> => handleOrderCreateDraft(raw, deps);
}
