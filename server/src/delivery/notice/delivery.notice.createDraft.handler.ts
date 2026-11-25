/**
 * delivery.notice.createDraft
 *
 * 在 delivery 域创建一个「通知草稿」(draft notice)。
 * 该操作是纯草稿副作用：不产生订单承诺变更、不产生库存影响、不发送任何外部消息，
 * 因此在契约中 orderCommitmentChanged / externalMessagesSent 恒为 false、inventoryEffect 恒为 'none'、
 * 且 result 中的 noticeIds / createdClosureIds / carryoverIds / sourceNoticeVersions / newNoticeLineIds
 * 均为空数组（maxItems: 0，schema 已冻结）。
 *
 * 分层：
 *  - parseCreateDraftRequest  : 入参校验（对应 request.schema.json 的 required / const / format / 长度 / additionalProperties=false）
 *  - createCreateDraftHandler : 编排（幂等判定 -> 草稿聚合 -> 回执）
 *  - CreateDraftRepo          : 数据访问（幂等因子表 + 草稿表），默认内存实现
 */
import { createHash, randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u21-delivery-notice.design.1';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const DATE_TIME_PATTERN = /(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'body',
]);

/* ------------------------------------------------------------------ *
 * Result / Error
 * ------------------------------------------------------------------ */

export type Ok<T> = { readonly ok: true; readonly value: T };
export type Err<E> = { readonly ok: false; readonly error: E };
export type Result<T, E> = Ok<T> | Err<E>;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

export type DeliveryNoticeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_KEY_CONFLICT';

export interface FieldIssue {
  readonly path: string;
  readonly message: string;
}

export interface DeliveryNoticeError {
  readonly code: DeliveryNoticeErrorCode;
  readonly message: string;
  readonly issues: readonly FieldIssue[];
}

function fail(
  code: DeliveryNoticeErrorCode,
  message: string,
  issues: readonly FieldIssue[],
): Err<DeliveryNoticeError> {
  return err({ code, message, issues });
}

/* ------------------------------------------------------------------ *
 * 契约类型
 * ------------------------------------------------------------------ */

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly policyRevisionId: string;
  readonly sourceContext: Record<string, unknown>;
  readonly reason: string;
  readonly body: Record<string, unknown>;
}

export interface CreateDraftResult {
  readonly noticeIds: string[];
  readonly changeId: null;
  readonly createdClosureIds: string[];
  readonly carryoverIds: string[];
  readonly sourceNoticeVersions: Array<{ id: string; committedVersion: string }>;
  readonly newDraftId: string;
  readonly draftRevisionId: string;
  readonly newNoticeLineIds: string[];
  readonly customerEligibilityArchive: null;
  readonly disposition: 'draft_saved';
  readonly orderCommitmentChanged: false;
  readonly inventoryEffect: 'none';
  readonly externalMessagesSent: false;
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: CreateDraftResult;
}

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (kind === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function defaultFingerprint(request: CreateDraftRequest): string {
  return sha256Hex(canonicalize({ ...request }));
}

function sourceDocumentId(sourceContext: Record<string, unknown>): string {
  const rawId = sourceContext.id;
  if (typeof rawId === 'string' && UUID_PATTERN.test(rawId)) return rawId;
  return `sha256:${sha256Hex(canonicalize(sourceContext))}`;
}

function cloneResponse(response: CreateDraftResponse): CreateDraftResponse {
  return JSON.parse(JSON.stringify(response)) as CreateDraftResponse;
}

/* ------------------------------------------------------------------ *
 * 入参校验（request.schema.json）
 * ------------------------------------------------------------------ */

export function parseCreateDraftRequest(
  raw: unknown,
): Result<CreateDraftRequest, DeliveryNoticeError> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request must be a JSON object', [
      { path: '$', message: 'expected a JSON object' },
    ]);
  }

  const issues: FieldIssue[] = [];

  for (const key of Object.keys(raw)) {
    if (!REQUEST_KEYS.has(key)) {
      issues.push({ path: `$.${key}`, message: 'is not allowed (additionalProperties=false)' });
    }
  }

  const schemaVersion = raw.schemaVersion;
  if (schemaVersion === undefined) {
    issues.push({ path: '$.schemaVersion', message: 'is required' });
  } else if (schemaVersion !== SCHEMA_VERSION) {
    return fail('UNSUPPORTED_SCHEMA_VERSION', `schemaVersion must be "${SCHEMA_VERSION}"`, [
      { path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` },
    ]);
  }

  const idempotencyKey = raw.idempotencyKey;
  if (typeof idempotencyKey !== 'string') {
    issues.push({ path: '$.idempotencyKey', message: 'is required and must be a string' });
  } else if (idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    issues.push({ path: '$.idempotencyKey', message: 'must be 1..128 characters' });
  }

  const policyRevisionId = raw.policyRevisionId;
  if (typeof policyRevisionId !== 'string' || !UUID_PATTERN.test(policyRevisionId)) {
    issues.push({ path: '$.policyRevisionId', message: 'is required and must be a uuid' });
  }

  const sourceContext = raw.sourceContext;
  if (!isPlainObject(sourceContext)) {
    issues.push({ path: '$.sourceContext', message: 'is required and must be an object' });
  } else {
    if (Object.keys(sourceContext).length === 0) {
      issues.push({ path: '$.sourceContext', message: 'must not be empty' });
    }
    const documentId = sourceContext.id;
    if (documentId !== undefined && (typeof documentId !== 'string' || !UUID_PATTERN.test(documentId))) {
      issues.push({ path: '$.sourceContext.id', message: 'must be a uuid' });
    }
    const committedVersion = sourceContext.committedVersion;
    if (
      committedVersion !== undefined &&
      (typeof committedVersion !== 'string' || !VERSION_PATTERN.test(committedVersion))
    ) {
      issues.push({
        path: '$.sourceContext.committedVersion',
        message: 'must be a positive integer string',
      });
    }
  }

  const reason = raw.reason;
  if (typeof reason !== 'string') {
    issues.push({ path: '$.reason', message: 'is required and must be a string' });
  } else if (reason.length < 1 || reason.length > 2000) {
    issues.push({ path: '$.reason', message: 'must be 1..2000 characters' });
  }

  const body = raw.body;
  if (!isPlainObject(body)) {
    issues.push({ path: '$.body', message: 'is required and must be an object' });
  } else if (Object.keys(body).length === 0) {
    issues.push({ path: '$.body', message: 'must not be empty' });
  }

  if (issues.length > 0) {
    return fail('INVALID_ARGUMENT', 'request failed schema validation', issues);
  }

  return ok({
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey as string,
    policyRevisionId: policyRevisionId as string,
    sourceContext: sourceContext as Record<string, unknown>,
    reason: reason as string,
    body: body as Record<string, unknown>,
  });
}

/* ------------------------------------------------------------------ *
 * 出参自检（response.schema.json，防回归）
 * ------------------------------------------------------------------ */

export function assertCreateDraftResponse(response: CreateDraftResponse): void {
  const violation = (message: string): never => {
    throw new Error(`delivery.notice.createDraft response contract violation: ${message}`);
  };

  if (response.schemaVersion !== SCHEMA_VERSION) violation('schemaVersion');
  if (!UUID_PATTERN.test(response.receiptId)) violation('receiptId');
  if (!UUID_PATTERN.test(response.snapshotId)) violation('snapshotId');
  if (!DATE_TIME_PATTERN.test(response.completedAt)) violation('completedAt');
  if (response.replayed !== false) violation('replayed');

  const result = response.result;
  if (result.noticeIds.length !== 0) violation('result.noticeIds');
  if (result.changeId !== null) violation('result.changeId');
  if (result.createdClosureIds.length !== 0) violation('result.createdClosureIds');
  if (result.carryoverIds.length !== 0) violation('result.carryoverIds');
  if (result.sourceNoticeVersions.length !== 0) violation('result.sourceNoticeVersions');
  if (!UUID_PATTERN.test(result.newDraftId)) violation('result.newDraftId');
  if (!UUID_PATTERN.test(result.draftRevisionId)) violation('result.draftRevisionId');
  if (result.newNoticeLineIds.length !== 0) violation('result.newNoticeLineIds');
  if (result.customerEligibilityArchive !== null) violation('result.customerEligibilityArchive');
  if (result.disposition !== 'draft_saved') violation('result.disposition');
  if (result.orderCommitmentChanged !== false) violation('result.orderCommitmentChanged');
  if (result.inventoryEffect !== 'none') violation('result.inventoryEffect');
  if (result.externalMessagesSent !== false) violation('result.externalMessagesSent');
}

/* ------------------------------------------------------------------ *
 * repo（数据访问）
 * ------------------------------------------------------------------ */

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface DraftRecord {
  readonly draftKey: string;
  readonly draftId: string;
  readonly policyRevisionId: string;
  readonly sourceDocumentId: string;
  readonly lastRevisionId: string;
  readonly updatedAt: string;
}

export interface CreateDraftRepo {
  findIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
  findDraft(draftKey: string): Promise<DraftRecord | undefined>;
  saveDraft(record: DraftRecord): Promise<void>;
}

export class InMemoryCreateDraftRepo implements CreateDraftRepo {
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();
  private readonly drafts = new Map<string, DraftRecord>();

  async findIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotencyRecords.get(key);
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    this.idempotencyRecords.set(record.idempotencyKey, record);
  }

  async findDraft(draftKey: string): Promise<DraftRecord | undefined> {
    return this.drafts.get(draftKey);
  }

  async saveDraft(record: DraftRecord): Promise<void> {
    this.drafts.set(record.draftKey, record);
  }

  get draftCount(): number {
    return this.drafts.size;
  }

  get idempotencyCount(): number {
    return this.idempotencyRecords.size;
  }
}

/* ------------------------------------------------------------------ *
 * handler + service 编排
 * ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  readonly repo?: CreateDraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly fingerprint?: (request: CreateDraftRequest) => string;
}

export type CreateDraftHandler = (
  input: unknown,
) => Promise<Result<CreateDraftResponse, DeliveryNoticeError>>;

export function createCreateDraftHandler(deps: CreateDraftDeps = {}): CreateDraftHandler {
  const repo: CreateDraftRepo = deps.repo ?? new InMemoryCreateDraftRepo();
  const now: () => Date = deps.now ?? (() => new Date());
  const newId: () => string = deps.newId ?? (() => randomUUID());
  const fingerprint = deps.fingerprint ?? defaultFingerprint;

  return async function handleCreateDraft(
    input: unknown,
  ): Promise<Result<CreateDraftResponse, DeliveryNoticeError>> {
    // 1. 入参校验
    const parsed = parseCreateDraftRequest(input);
    if (!parsed.ok) return parsed;
    const request = parsed.value;

    const requestFingerprint = fingerprint(request);

    // 2. 幂等：同一个 idempotencyKey 必须返回同一份回执
    const replay = await repo.findIdempotencyRecord(request.idempotencyKey);
    if (replay !== undefined) {
      if (replay.requestFingerprint !== requestFingerprint) {
        return fail(
          'IDEMPOTENCY_KEY_CONFLICT',
          'idempotencyKey has already been used with a different request payload',
          [{ path: '$.idempotencyKey', message: 'conflicts with a previous submission' }],
        );
      }
      return ok(cloneResponse(replay.response));
    }

    // 3. 业务：同一 policyRevision + 源单据 复用同一份草稿，仅推进 revision
    const documentId = sourceDocumentId(request.sourceContext);
    const draftKey = `${request.policyRevisionId}::${documentId}`;
    const existingDraft = await repo.findDraft(draftKey);
    const draftId = existingDraft === undefined ? newId() : existingDraft.draftId;
    const draftRevisionId = newId();
    const completedAt = now().toISOString();

    const response: CreateDraftResponse = {
      schemaVersion: SCHEMA_VERSION,
      receiptId: newId(),
      snapshotId: newId(),
      completedAt,
      replayed: false,
      result: {
        noticeIds: [],
        changeId: null,
        createdClosureIds: [],
        carryoverIds: [],
        sourceNoticeVersions: [],
        newDraftId: draftId,
        draftRevisionId,
        newNoticeLineIds: [],
        customerEligibilityArchive: null,
        disposition: 'draft_saved',
        orderCommitmentChanged: false,
        inventoryEffect: 'none',
        externalMessagesSent: false,
      },
    };

    assertCreateDraftResponse(response);

    // 4. 持久化 + 记录幂等因子
    await repo.saveDraft({
      draftKey,
      draftId,
      policyRevisionId: request.policyRevisionId,
      sourceDocumentId: documentId,
      lastRevisionId: draftRevisionId,
      updatedAt: completedAt,
    });
    await repo.saveIdempotencyRecord({
      idempotencyKey: request.idempotencyKey,
      requestFingerprint,
      response: cloneResponse(response),
    });

    return ok(response);
  };
}

const defaultHandler: CreateDraftHandler = createCreateDraftHandler();

/** 默认装配（内存 repo）下的 entry，供上层路由直接调用。 */
export const createDraft: CreateDraftHandler = (input: unknown) => defaultHandler(input);
