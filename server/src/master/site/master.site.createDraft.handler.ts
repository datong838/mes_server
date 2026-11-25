import { randomUUID } from 'node:crypto';

/** 命令码（与冻结契约 response.receipt.commandCode 一致） */
export const CREATE_DRAFT_COMMAND_CODE = 'master.site.createDraft' as const;
/** 契约版本号（request.schemaVersion 常量） */
export const CREATE_DRAFT_SCHEMA_VERSION = 'u21-core.1' as const;
/** 证据修订数量上限（request.payload.sourceEvidenceRevisionIds.maxItems） */
export const MAX_EVIDENCE_REVISIONS = 500;

/* ------------------------------------------------------------------ */
/* 错误模型                                                            */
/* ------------------------------------------------------------------ */

export type MasterSiteCreateDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT';

export class MasterSiteCreateDraftError extends Error {
  readonly code: MasterSiteCreateDraftErrorCode;
  readonly path: string;

  constructor(code: MasterSiteCreateDraftErrorCode, message: string, path = '$') {
    super(message);
    this.name = 'MasterSiteCreateDraftError';
    this.code = code;
    this.path = path;
  }
}

/* ------------------------------------------------------------------ */
/* 领域类型（严格对齐冻结的 request / response schema）                 */
/* ------------------------------------------------------------------ */

export interface CreateDraftTarget {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface CreateDraftPayloadFields {
  readonly code: string;
  readonly name: string;
  readonly timezone: string;
}

export interface CreateDraftPayload {
  readonly target?: CreateDraftTarget;
  readonly fields: CreateDraftPayloadFields;
  readonly sourceEvidenceRevisionIds: readonly string[];
  readonly policyRevisionId: string;
}

export interface CreateDraftCommand {
  readonly schemaVersion: typeof CREATE_DRAFT_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef?: string;
  readonly dependencySnapshotId?: string;
  readonly payload: CreateDraftPayload;
}

export interface CreateDraftAffectedObject {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface CreateDraftReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof CREATE_DRAFT_COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: 'draft';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly CreateDraftAffectedObject[];
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: 'create' | 'amend';
}

export interface MasterSiteCreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CreateDraftReceipt;
  readonly result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 入参校验（additionalProperties=false 全量还原）                      */
/* ------------------------------------------------------------------ */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const ROOT_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;
const PAYLOAD_KEYS = ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'] as const;
const FIELDS_KEYS = ['code', 'name', 'timezone'] as const;
const TARGET_KEYS = ['id', 'expectedVersion'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, path: string): MasterSiteCreateDraftError {
  return new MasterSiteCreateDraftError('INVALID_ARGUMENT', message, path);
}

function expectObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw invalid(`${path} 必须为 JSON 对象`, path);
  }
  return value;
}

function assertNoUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path} 存在未定义字段: ${key}`, `${path}.${key}`);
    }
  }
}

function expectString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw invalid(`${path} 必须为字符串`, path);
  }
  if (value.length < min || value.length > max) {
    throw invalid(`${path} 长度必须在 [${min}, ${max}] 之间，实际 ${value.length}`, path);
  }
  return value;
}

function expectUuid(value: unknown, path: string): string {
  const text = expectString(value, path, 1, 2000);
  if (!UUID_PATTERN.test(text)) {
    throw invalid(`${path} 必须为 UUID`, path);
  }
  return text;
}

function expectCalendarDate(value: unknown, path: string): string {
  const text = expectString(value, path, 10, 10);
  const match = DATE_PATTERN.exec(text);
  if (!match) {
    throw invalid(`${path} 必须为 YYYY-MM-DD 格式的日期`, path);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw invalid(`${path} 不是合法的日历日`, path);
  }
  return text;
}

function expectPositiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid(`${path} 必须为 >= 1 的整数`, path);
  }
  return value;
}

export function parseCreateDraftCommand(raw: unknown): CreateDraftCommand {
  const root = expectObject(raw, '$');
  assertNoUnknownKeys(root, ROOT_KEYS, '$');

  if (root.schemaVersion !== CREATE_DRAFT_SCHEMA_VERSION) {
    throw invalid(`$.schemaVersion 必须为 ${CREATE_DRAFT_SCHEMA_VERSION}`, '$.schemaVersion');
  }
  const idempotencyKey = expectString(root.idempotencyKey, '$.idempotencyKey', 1, 128);
  const businessDate = expectCalendarDate(root.businessDate, '$.businessDate');
  const reason = expectString(root.reason, '$.reason', 1, 2000);

  const approvalRef =
    root.approvalRef === undefined ? undefined : expectUuid(root.approvalRef, '$.approvalRef');
  const dependencySnapshotId =
    root.dependencySnapshotId === undefined
      ? undefined
      : expectUuid(root.dependencySnapshotId, '$.dependencySnapshotId');

  const payloadRaw = expectObject(root.payload, '$.payload');
  assertNoUnknownKeys(payloadRaw, PAYLOAD_KEYS, '$.payload');

  const fieldsRaw = expectObject(payloadRaw.fields, '$.payload.fields');
  assertNoUnknownKeys(fieldsRaw, FIELDS_KEYS, '$.payload.fields');
  const fields: CreateDraftPayloadFields = {
    code: expectString(fieldsRaw.code, '$.payload.fields.code', 1, 64),
    name: expectString(fieldsRaw.name, '$.payload.fields.name', 1, 200),
    timezone: expectString(fieldsRaw.timezone, '$.payload.fields.timezone', 1, 64),
  };

  let target: CreateDraftTarget | undefined;
  if (payloadRaw.target !== undefined) {
    const targetRaw = expectObject(payloadRaw.target, '$.payload.target');
    assertNoUnknownKeys(targetRaw, TARGET_KEYS, '$.payload.target');
    target = {
      id: expectUuid(targetRaw.id, '$.payload.target.id'),
      expectedVersion: expectPositiveInteger(
        targetRaw.expectedVersion,
        '$.payload.target.expectedVersion',
      ),
    };
  }

  const evidenceRaw = payloadRaw.sourceEvidenceRevisionIds;
  if (!Array.isArray(evidenceRaw)) {
    throw invalid('$.payload.sourceEvidenceRevisionIds 必须为数组', '$.payload.sourceEvidenceRevisionIds');
  }
  if (evidenceRaw.length < 1 || evidenceRaw.length > MAX_EVIDENCE_REVISIONS) {
    throw invalid(
      `$.payload.sourceEvidenceRevisionIds 元素数量必须在 [1, ${MAX_EVIDENCE_REVISIONS}] 之间`,
      '$.payload.sourceEvidenceRevisionIds',
    );
  }
  const sourceEvidenceRevisionIds = evidenceRaw.map((item, index) =>
    expectUuid(item, `$.payload.sourceEvidenceRevisionIds[${index}]`),
  );

  const policyRevisionId = expectUuid(
    payloadRaw.policyRevisionId,
    '$.payload.policyRevisionId',
  );

  return {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    ...(approvalRef === undefined ? {} : { approvalRef }),
    ...(dependencySnapshotId === undefined ? {} : { dependencySnapshotId }),
    payload: {
      ...(target === undefined ? {} : { target }),
      fields,
      sourceEvidenceRevisionIds,
      policyRevisionId,
    },
  };
}

/* ------------------------------------------------------------------ */
/* repo：幂等回执表 + 草稿表（内存实现，可替换）                        */
/* ------------------------------------------------------------------ */

export interface IdempotencyEntry {
  readonly fingerprint: string;
  readonly response: MasterSiteCreateDraftResponse;
}

export class InMemoryIdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();

  get(key: string): IdempotencyEntry | null {
    return this.entries.get(key) ?? null;
  }

  put(key: string, entry: IdempotencyEntry): void {
    this.entries.set(key, entry);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface SiteDraftRecord {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: 'create' | 'amend';
  readonly targetId: string | null;
  readonly expectedVersion: number | null;
  readonly fields: CreateDraftPayloadFields;
  readonly policyRevisionId: string;
  readonly sourceEvidenceRevisionIds: readonly string[];
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string | null;
  readonly dependencySnapshotId: string | null;
  readonly createdAt: string;
}

export class InMemorySiteDraftRepository {
  private readonly records = new Map<string, SiteDraftRecord>();

  save(record: SiteDraftRecord): void {
    this.records.set(record.draftId, record);
  }

  findById(draftId: string): SiteDraftRecord | null {
    return this.records.get(draftId) ?? null;
  }

  listByTarget(targetId: string): SiteDraftRecord[] {
    return [...this.records.values()].filter((record) => record.targetId === targetId);
  }

  get size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
  }
}

/* ------------------------------------------------------------------ */
/* handler：校验 + 幂等 + 编排                                          */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  readonly now: () => Date;
  readonly newId: () => string;
  readonly idempotencyStore: InMemoryIdempotencyStore;
  readonly draftRepository: InMemorySiteDraftRepository;
}

export type CreateDraftHandler = (raw: unknown) => MasterSiteCreateDraftResponse;

export function createMasterSiteCreateDraftHandler(
  deps: Partial<CreateDraftDeps> = {},
): CreateDraftHandler {
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());
  const idempotencyStore = deps.idempotencyStore ?? new InMemoryIdempotencyStore();
  const draftRepository = deps.draftRepository ?? new InMemorySiteDraftRepository();

  return (raw: unknown): MasterSiteCreateDraftResponse => {
    // 1) 入参校验（先校验再查幂等，非法请求永远拿不到历史回执）
    const command = parseCreateDraftCommand(raw);
    const fingerprint = JSON.stringify(command);

    // 2) 幂等：同键同内容 -> 重放；同键不同内容 -> 冲突
    const cached = idempotencyStore.get(command.idempotencyKey);
    if (cached !== null) {
      if (cached.fingerprint !== fingerprint) {
        throw new MasterSiteCreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          `幂等键 ${command.idempotencyKey} 已被不同请求内容使用`,
          '$.idempotencyKey',
        );
      }
      return {
        status: 'completed',
        receipt: { ...cached.response.receipt, replayed: true },
        result: { ...cached.response.result },
      };
    }

    // 3) 业务编排：有 target 即修订（amend），否则为新建（create）
    const changeKind: 'create' | 'amend' = command.payload.target ? 'amend' : 'create';
    const draftVersion = command.payload.target ? command.payload.target.expectedVersion + 1 : 1;
    const draftId = newId();
    const receiptId = newId();
    const completedAt = now().toISOString();

    const response: MasterSiteCreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: CREATE_DRAFT_COMMAND_CODE,
        idempotencyKey: command.idempotencyKey,
        resultKind: 'draft',
        completedAt,
        replayed: false,
        affectedObjects: [
          { objectType: 'master.site.draft', objectId: draftId, version: draftVersion },
        ],
      },
      result: { draftId, draftVersion, changeKind },
    };

    draftRepository.save({
      draftId,
      draftVersion,
      changeKind,
      targetId: command.payload.target ? command.payload.target.id : null,
      expectedVersion: command.payload.target ? command.payload.target.expectedVersion : null,
      fields: command.payload.fields,
      policyRevisionId: command.payload.policyRevisionId,
      sourceEvidenceRevisionIds: [...command.payload.sourceEvidenceRevisionIds],
      businessDate: command.businessDate,
      reason: command.reason,
      approvalRef: command.approvalRef ?? null,
      dependencySnapshotId: command.dependencySnapshotId ?? null,
      createdAt: completedAt,
    });

    idempotencyStore.put(command.idempotencyKey, { fingerprint, response });

    return response;
  };
}

/** 进程内默认单例（生产装配时可替换为带持久化的依赖） */
export const masterSiteCreateDraftHandler: CreateDraftHandler =
  createMasterSiteCreateDraftHandler();
