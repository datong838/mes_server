/**
 * engineering.spec.createDraft
 *
 * 契约: cloud/contracts/schemas/engineering.spec.createDraft.{request,response}.schema.json
 * 分层:
 *   - validateRequest: 入参校验（additionalProperties=false / const 字段 / document.ref / nativeRequest）
 *   - CreateDraftHandler: 编排 + 业务（幂等键、内容摘要、草稿标识推导）
 *   - InMemoryDraftRepo: 数据访问（幂等记录）
 */
import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 'u22-sales-engineering-plan.design.1' as const;
export const COMMAND_CODE = 'engineering.spec.createDraft' as const;
export const CONTENT_CONTRACT_CODE = 'chain436-draft-content/engineering.spec.1' as const;
export const LINE_CODEC_REGISTRY_REF_ID = 'chain436:line-codec-registry/engineering.spec.1' as const;
export const EFFECT_DECISION_ALLOWED = 'allowed_domain_effect' as const;

/** document.ref 的最小可判别形态（契约中以 $ref 引用，此处收敛为稳定 refId）。 */
export interface DocumentRef {
  readonly refId: string;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_SCHEMA_VERSION'
  | 'INVALID_COMMAND_CODE'
  | 'UNEXPECTED_FIELD'
  | 'INVALID_DOCUMENT_REF'
  | 'INVALID_NATIVE_REQUEST'
  | 'IDEMPOTENCY_CONFLICT';

export type ErrorStatus = 400 | 409;

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface DraftContent {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly contentSchemaRevisionId: string;
  readonly contentDigest: string;
  readonly contentContractCode: typeof CONTENT_CONTRACT_CODE;
  readonly lineCodecRegistry: DocumentRef;
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly nativeResponse: Record<string, unknown>;
  readonly sourceUsed: DocumentRef;
  readonly effectDecision: typeof EFFECT_DECISION_ALLOWED;
  readonly diagnostic: DocumentRef | null;
  readonly draftContent: DraftContent;
}

export type HandlerResult =
  | { readonly ok: true; readonly status: 200; readonly body: CreateDraftResponse }
  | { readonly ok: false; readonly status: ErrorStatus; readonly error: HandlerError };

export interface ValidatedRequest {
  readonly businessIntent: DocumentRef;
  readonly source: DocumentRef;
  readonly guard: DocumentRef;
  readonly nativeRequest: Record<string, unknown>;
}

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface DraftRepoRecord {
  readonly key: string;
  readonly requestDigest: string;
  readonly response: CreateDraftResponse;
}

export interface DraftRepo {
  findByKey(key: string): DraftRepoRecord | undefined;
  save(record: DraftRepoRecord): void;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, DraftRepoRecord>();

  findByKey(key: string): DraftRepoRecord | undefined {
    return this.store.get(key);
  }

  save(record: DraftRepoRecord): void {
    this.store.set(record.key, record);
  }

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

const ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'commandCode',
  'businessIntent',
  'source',
  'guard',
  'nativeRequest',
]);

const DOCUMENT_REF_ID_FIELDS: readonly string[] = ['refId', 'id', 'documentRefId'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ParseResult<never> {
  const error: HandlerError = details === undefined ? { code, message } : { code, message, details };
  return { ok: false, error };
}

/** 稳定序列化：键排序 + 递归，保证摘要可复现。 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 由摘要确定性推导 UUID（version 5 形态，variant 8/9/a/b）。 */
export function uuidFromDigest(digest: string): string {
  const h = digest.toLowerCase();
  const variant = ((parseInt(h.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    `5${h.slice(13, 16)}`,
    `${variant}${h.slice(17, 20)}`,
    h.slice(20, 32),
  ].join('-');
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function parseDocumentRef(value: unknown, field: string): ParseResult<DocumentRef> {
  if (!isPlainObject(value)) {
    return fail('INVALID_DOCUMENT_REF', `${field} must be a document ref object`, { field });
  }
  for (const candidate of DOCUMENT_REF_ID_FIELDS) {
    const raw = value[candidate];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return { ok: true, value: { refId: raw.trim() } };
    }
  }
  return fail('INVALID_DOCUMENT_REF', `${field} must carry a non-empty refId`, { field });
}

export function validateRequest(input: unknown): ParseResult<ValidatedRequest> {
  if (!isPlainObject(input)) {
    return fail('INVALID_REQUEST', 'request body must be a plain object');
  }

  const unexpected = Object.keys(input).filter((key) => !ALLOWED_FIELDS.has(key));
  if (unexpected.length > 0) {
    return fail('UNEXPECTED_FIELD', `unexpected field(s): ${unexpected.join(',')}`, {
      fields: unexpected,
    });
  }

  if (input.schemaVersion !== SCHEMA_VERSION) {
    return fail('INVALID_SCHEMA_VERSION', `schemaVersion must equal ${SCHEMA_VERSION}`, {
      expected: SCHEMA_VERSION,
    });
  }

  if (input.commandCode !== COMMAND_CODE) {
    return fail('INVALID_COMMAND_CODE', `commandCode must equal ${COMMAND_CODE}`, {
      expected: COMMAND_CODE,
    });
  }

  const businessIntent = parseDocumentRef(input.businessIntent, 'businessIntent');
  if (!businessIntent.ok) {
    return businessIntent;
  }

  const source = parseDocumentRef(input.source, 'source');
  if (!source.ok) {
    return source;
  }

  const guard = parseDocumentRef(input.guard, 'guard');
  if (!guard.ok) {
    return guard;
  }

  const nativeRequest = input.nativeRequest;
  if (!isPlainObject(nativeRequest) || Object.keys(nativeRequest).length === 0) {
    return fail('INVALID_NATIVE_REQUEST', 'nativeRequest must be a non-empty object', {
      field: 'nativeRequest',
    });
  }

  return {
    ok: true,
    value: {
      businessIntent: businessIntent.value,
      source: source.value,
      guard: guard.value,
      nativeRequest,
    },
  };
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

function buildIdempotencyKey(request: ValidatedRequest): string {
  return `${COMMAND_CODE}|${request.businessIntent.refId}|${request.source.refId}`;
}

function buildRequestDigest(request: ValidatedRequest): string {
  return sha256Hex(
    canonicalize({
      businessIntent: request.businessIntent,
      source: request.source,
      guard: request.guard,
      nativeRequest: request.nativeRequest,
    }),
  );
}

function buildResponse(request: ValidatedRequest, key: string): CreateDraftResponse {
  const contentDigest = sha256Hex(
    canonicalize({
      contentContractCode: CONTENT_CONTRACT_CODE,
      businessIntent: request.businessIntent,
      source: request.source,
      guard: request.guard,
      nativeRequest: request.nativeRequest,
    }),
  );

  const contentSchemaRevisionId = uuidFromDigest(sha256Hex(`contentSchemaRevision:${CONTENT_CONTRACT_CODE}`));
  const draftId = uuidFromDigest(sha256Hex(`draft:${key}`));
  const draftRevisionId = uuidFromDigest(sha256Hex(`draftRevision:${key}:${contentDigest}`));

  return {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    nativeResponse: {
      accepted: true,
      draftId,
      draftRevisionId,
      contentDigest,
      effectDecision: EFFECT_DECISION_ALLOWED,
    },
    sourceUsed: request.source,
    effectDecision: EFFECT_DECISION_ALLOWED,
    diagnostic: null,
    draftContent: {
      draftId,
      draftRevisionId,
      contentSchemaRevisionId,
      contentDigest,
      contentContractCode: CONTENT_CONTRACT_CODE,
      lineCodecRegistry: { refId: LINE_CODEC_REGISTRY_REF_ID },
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export class CreateDraftHandler {
  readonly repo: InMemoryDraftRepo;

  constructor(repo: InMemoryDraftRepo = new InMemoryDraftRepo()) {
    this.repo = repo;
  }

  handle(input: unknown): HandlerResult {
    const parsed = validateRequest(input);
    if (!parsed.ok) {
      return { ok: false, status: 400, error: parsed.error };
    }

    const request = parsed.value;
    const key = buildIdempotencyKey(request);
    const requestDigest = buildRequestDigest(request);

    const existing = this.repo.findByKey(key);
    if (existing !== undefined) {
      if (existing.requestDigest !== requestDigest) {
        return {
          ok: false,
          status: 409,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'same idempotency key resubmitted with a different payload',
            details: { key },
          },
        };
      }
      return { ok: true, status: 200, body: existing.response };
    }

    const body = buildResponse(request, key);
    this.repo.save({ key, requestDigest, response: body });
    return { ok: true, status: 200, body };
  }
}

/** 进程内默认实例（无状态存储，测试请自行 new 以保证隔离）。 */
export const defaultCreateDraftHandler = new CreateDraftHandler();
