/**
 * engineering.routeParameterProfile.createDraft
 * 域 engineering / 模块 M-engineering
 *
 * 分层（同文件内聚，职责清晰）：
 *  - validateCreateDraftRequest : handler 层入参校验（对齐冻结的 request.schema.json）
 *  - RouteParameterProfileDraftStore : repo 层（进程内幂等持久化，按 idempotencyKey 去重）
 *  - RouteParameterProfileDraftService : service 层（业务编排：草稿标识派生 + 幂等 + 响应组装）
 *  - handleCreateDraft : handler 入口（校验 + 编排），错误以错误码返回
 */
import { createHash } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 0. 契约常量                                                         */
/* ------------------------------------------------------------------ */

export const SCHEMA_VERSION = 'u22-sales-engineering-plan.design.1';
export const COMMAND_CODE = 'engineering.routeParameterProfile.createDraft';
export const CONTENT_CONTRACT_CODE = 'chain436-draft-content/engineering.routeParameterProfile.1';
export const LINE_CODEC_REGISTRY_REF =
  'urn:mrpmes:codec-registry:engineering.routeParameterProfile:1';
export const CONTENT_SCHEMA_REVISION_SEED =
  'content-schema:engineering.routeParameterProfile:1';

export const EFFECT_DECISION_ALLOWED = 'allowed_domain_effect' as const;

const HEX64 = /^[0-9a-f]{64}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'commandCode',
  'businessIntent',
  'source',
  'guard',
  'nativeRequest',
]);

/* ------------------------------------------------------------------ */
/* 1. 类型定义                                                         */
/* ------------------------------------------------------------------ */

export interface DocumentRef {
  ref: string;
  digest?: string;
}

export interface CreateDraftRequest {
  schemaVersion: string;
  commandCode: string;
  businessIntent: DocumentRef;
  source: DocumentRef;
  guard: DocumentRef;
  nativeRequest: Record<string, unknown>;
}

export interface DraftContent {
  draftId: string;
  draftRevisionId: string;
  contentSchemaRevisionId: string;
  contentDigest: string;
  contentContractCode: typeof CONTENT_CONTRACT_CODE;
  lineCodecRegistry: DocumentRef;
}

export interface CreateDraftResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  commandCode: typeof COMMAND_CODE;
  nativeResponse: Record<string, unknown>;
  sourceUsed: DocumentRef;
  effectDecision: typeof EFFECT_DECISION_ALLOWED;
  diagnostic: DocumentRef | null;
  draftContent: DraftContent;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'COMMAND_CODE_MISMATCH';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  field?: string;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

/* ------------------------------------------------------------------ */
/* 2. 纯工具函数（确定性哈希 / UUID / 规范化序列化）                    */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 键序无关的规范化 JSON 序列化，用于内容摘要与幂等键。 */
function canonicalize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (kind === 'object') {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
      .join(',');
    return `{${body}}`;
  }
  return 'null';
}

/** 由种子确定性地派生 v5 风格 UUID（幂等：同输入必得同 id）。 */
function uuidFromSeed(seed: string): string {
  const hex = sha256Hex(seed);
  const variantByte = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  const g1 = hex.slice(0, 8);
  const g2 = hex.slice(8, 12);
  const g3 = `5${hex.slice(13, 16)}`;
  const g4 = `${variantByte}${hex.slice(18, 20)}`;
  const g5 = hex.slice(20, 32);
  const uuid = `${g1}-${g2}-${g3}-${g4}-${g5}`;
  if (!UUID_RE.test(uuid)) {
    throw new Error(`failed to derive deterministic uuid from seed: ${seed}`);
  }
  return uuid;
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function fail(code: ErrorCode, message: string, field?: string): { ok: false; error: HandlerError } {
  const error: HandlerError = { code, message };
  if (field !== undefined) {
    error.field = field;
  }
  return { ok: false, error };
}

/* ------------------------------------------------------------------ */
/* 3. Handler 层：入参校验                                             */
/* ------------------------------------------------------------------ */

function normalizeDocumentRef(
  value: unknown,
  field: string,
): { ok: true; value: DocumentRef } | { ok: false; error: HandlerError } {
  if (value === undefined || value === null) {
    return fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (!isPlainObject(value)) {
    return fail('INVALID_ARGUMENT', `${field} must be an object`, field);
  }
  const candidates: unknown[] = [value['ref'], value['uri'], value['id']];
  const picked = candidates.find(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
  if (picked === undefined) {
    return fail(
      'INVALID_ARGUMENT',
      `${field} must carry a non-empty ref/uri/id string`,
      `${field}.ref`,
    );
  }
  const digestRaw = value['digest'];
  if (digestRaw !== undefined && (typeof digestRaw !== 'string' || !HEX64.test(digestRaw))) {
    return fail(
      'INVALID_ARGUMENT',
      `${field}.digest must be 64 lowercase hex characters`,
      `${field}.digest`,
    );
  }
  const normalized: DocumentRef = { ref: picked.trim() };
  if (typeof digestRaw === 'string') {
    normalized.digest = digestRaw;
  }
  return { ok: true, value: normalized };
}

export function validateCreateDraftRequest(
  raw: unknown,
): { ok: true; value: CreateDraftRequest } | { ok: false; error: HandlerError } {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }

  const extraKeys = Object.keys(raw)
    .filter((key) => !REQUEST_KEYS.has(key))
    .sort();
  if (extraKeys.length > 0) {
    return fail(
      'INVALID_ARGUMENT',
      `unexpected property: ${extraKeys.join(', ')}`,
      extraKeys[0] ?? 'request',
    );
  }

  const schemaVersion = raw['schemaVersion'];
  if (schemaVersion === undefined) {
    return fail('MISSING_FIELD', 'schemaVersion is required', 'schemaVersion');
  }
  if (typeof schemaVersion !== 'string') {
    return fail('INVALID_ARGUMENT', 'schemaVersion must be a string', 'schemaVersion');
  }
  if (schemaVersion !== SCHEMA_VERSION) {
    return fail(
      'UNSUPPORTED_SCHEMA_VERSION',
      `unsupported schemaVersion: ${schemaVersion}, expected ${SCHEMA_VERSION}`,
      'schemaVersion',
    );
  }

  const commandCode = raw['commandCode'];
  if (commandCode === undefined) {
    return fail('MISSING_FIELD', 'commandCode is required', 'commandCode');
  }
  if (typeof commandCode !== 'string') {
    return fail('INVALID_ARGUMENT', 'commandCode must be a string', 'commandCode');
  }
  if (commandCode !== COMMAND_CODE) {
    return fail(
      'COMMAND_CODE_MISMATCH',
      `commandCode mismatch: ${commandCode}, expected ${COMMAND_CODE}`,
      'commandCode',
    );
  }

  const businessIntent = normalizeDocumentRef(raw['businessIntent'], 'businessIntent');
  if (!businessIntent.ok) {
    return businessIntent;
  }
  const source = normalizeDocumentRef(raw['source'], 'source');
  if (!source.ok) {
    return source;
  }
  const guard = normalizeDocumentRef(raw['guard'], 'guard');
  if (!guard.ok) {
    return guard;
  }

  const nativeRequestRaw = raw['nativeRequest'];
  if (nativeRequestRaw === undefined) {
    return fail('MISSING_FIELD', 'nativeRequest is required', 'nativeRequest');
  }
  if (!isPlainObject(nativeRequestRaw)) {
    return fail('INVALID_ARGUMENT', 'nativeRequest must be an object', 'nativeRequest');
  }
  if (Object.keys(nativeRequestRaw).length === 0) {
    return fail('MISSING_FIELD', 'nativeRequest must not be empty', 'nativeRequest');
  }
  const profileCode = nativeRequestRaw['profileCode'];
  if (
    profileCode !== undefined &&
    (typeof profileCode !== 'string' || profileCode.trim().length === 0)
  ) {
    return fail(
      'INVALID_ARGUMENT',
      'nativeRequest.profileCode must be a non-empty string',
      'nativeRequest.profileCode',
    );
  }
  const nativeLines = nativeRequestRaw['lines'];
  if (nativeLines !== undefined) {
    if (!Array.isArray(nativeLines)) {
      return fail(
        'INVALID_ARGUMENT',
        'nativeRequest.lines must be an array',
        'nativeRequest.lines',
      );
    }
    for (let index = 0; index < nativeLines.length; index += 1) {
      if (!isPlainObject(nativeLines[index])) {
        return fail(
          'INVALID_ARGUMENT',
          `nativeRequest.lines[${index}] must be an object`,
          `nativeRequest.lines[${index}]`,
        );
      }
    }
  }

  return {
    ok: true,
    value: {
      schemaVersion,
      commandCode,
      businessIntent: businessIntent.value,
      source: source.value,
      guard: guard.value,
      nativeRequest: deepClone(nativeRequestRaw),
    },
  };
}

/* ------------------------------------------------------------------ */
/* 4. Repo 层：幂等存储                                                */
/* ------------------------------------------------------------------ */

export class RouteParameterProfileDraftStore {
  private readonly records = new Map<string, CreateDraftResponse>();

  findByIdempotencyKey(idempotencyKey: string): CreateDraftResponse | undefined {
    const found = this.records.get(idempotencyKey);
    return found === undefined ? undefined : deepClone(found);
  }

  save(idempotencyKey: string, response: CreateDraftResponse): void {
    this.records.set(idempotencyKey, deepClone(response));
  }

  get size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
  }
}

/* ------------------------------------------------------------------ */
/* 5. Service 层：业务编排                                             */
/* ------------------------------------------------------------------ */

export class RouteParameterProfileDraftService {
  private readonly store: RouteParameterProfileDraftStore;

  constructor(store: RouteParameterProfileDraftStore = new RouteParameterProfileDraftStore()) {
    this.store = store;
  }

  createDraft(raw: unknown): Result<CreateDraftResponse> {
    const validated = validateCreateDraftRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const request = validated.value;

    const idempotencyKey = sha256Hex(
      canonicalize({
        businessIntent: request.businessIntent.ref,
        source: request.source.ref,
        nativeRequest: request.nativeRequest,
      }),
    );

    const existing = this.store.findByIdempotencyKey(idempotencyKey);
    if (existing !== undefined) {
      return { ok: true, value: existing };
    }

    const draftContent: DraftContent = {
      draftId: uuidFromSeed(`draft:${idempotencyKey}`),
      draftRevisionId: uuidFromSeed(`draft-revision:${idempotencyKey}:1`),
      contentSchemaRevisionId: uuidFromSeed(CONTENT_SCHEMA_REVISION_SEED),
      contentDigest: sha256Hex(canonicalize(request.nativeRequest)),
      contentContractCode: CONTENT_CONTRACT_CODE,
      lineCodecRegistry: { ref: LINE_CODEC_REGISTRY_REF },
    };

    const profileCode = request.nativeRequest['profileCode'];
    const nativeResponse: Record<string, unknown> = {
      status: 'draft_created',
      draftId: draftContent.draftId,
      draftRevisionId: draftContent.draftRevisionId,
      profileCode: typeof profileCode === 'string' ? profileCode : null,
    };

    const response: CreateDraftResponse = {
      schemaVersion: SCHEMA_VERSION,
      commandCode: COMMAND_CODE,
      nativeResponse,
      sourceUsed: deepClone(request.source),
      effectDecision: EFFECT_DECISION_ALLOWED,
      diagnostic: null,
      draftContent,
    };

    this.store.save(idempotencyKey, response);
    return { ok: true, value: deepClone(response) };
  }
}

/* ------------------------------------------------------------------ */
/* 6. Handler 入口                                                     */
/* ------------------------------------------------------------------ */

const defaultService = new RouteParameterProfileDraftService();

export function handleCreateDraft(raw: unknown): Result<CreateDraftResponse> {
  return defaultService.createDraft(raw);
}

export const createDraft = handleCreateDraft;
