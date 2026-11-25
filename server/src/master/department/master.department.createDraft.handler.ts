import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'master.department.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const REGISTERED_OBJECT_TYPE = 'master.department' as const;

export type ChangeKind = 'create' | 'amend';

export interface ObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface DepartmentDraftFields {
  readonly siteId: ObjectRef;
  readonly parentId?: ObjectRef;
  readonly code: string;
  readonly name: string;
}

export interface CreateDraftPayload {
  readonly target?: ObjectRef;
  readonly fields: DepartmentDraftFields;
  readonly sourceEvidenceRevisionIds: readonly string[];
  readonly policyRevisionId: string;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef?: string;
  readonly dependencySnapshotId?: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObject {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface CommandReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: 'draft';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CommandReceipt;
  readonly result: CreateDraftResult;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'POLICY_REVISION_NOT_FOUND'
  | 'EVIDENCE_NOT_ACCESSIBLE'
  | 'REFERENCE_NOT_FOUND'
  | 'REFERENCE_STALE'
  | 'INTERNAL_ERROR';

export interface ErrorBody {
  readonly error: {
    readonly code: ErrorCode;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };
}

export type HandlerOutcome =
  | { readonly ok: true; readonly status: 200; readonly body: CreateDraftResponse }
  | { readonly ok: false; readonly status: number; readonly body: ErrorBody };

export type CreateDraftHandler = (input: unknown) => Promise<HandlerOutcome>;

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type ParseResult =
  | { readonly ok: true; readonly value: CreateDraftRequest }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const ROOT_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];
const PAYLOAD_KEYS: readonly string[] = ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'];
const FIELD_KEYS: readonly string[] = ['siteId', 'parentId', 'code', 'name'];
const REF_KEYS: readonly string[] = ['id', 'expectedVersion'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknown(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: 'schema 不允许的额外字段' });
    }
  }
}

function requireString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  issues: ValidationIssue[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: '必须是字符串' });
    return undefined;
  }
  if (value.length < minLength || value.length > maxLength) {
    issues.push({ path, message: `长度必须在 ${minLength}..${maxLength} 之间` });
    return undefined;
  }
  return value;
}

function requireUuid(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    issues.push({ path, message: '必须是 uuid' });
    return undefined;
  }
  return value;
}

function requireDate(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    issues.push({ path, message: '必须是 YYYY-MM-DD 格式的日期' });
    return undefined;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    issues.push({ path, message: '必须是真实存在的日历日期' });
    return undefined;
  }
  return value;
}

function parseObjectRef(value: unknown, path: string, issues: ValidationIssue[]): ObjectRef | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: '必须是对象' });
    return undefined;
  }
  rejectUnknown(value, REF_KEYS, path, issues);
  const id = requireUuid(value.id, `${path}.id`, issues);
  const expectedVersion = value.expectedVersion;
  let version: number | undefined;
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    issues.push({ path: `${path}.expectedVersion`, message: '必须是 >= 1 的整数' });
  } else {
    version = expectedVersion;
  }
  if (id === undefined || version === undefined) return undefined;
  return { id, expectedVersion: version };
}

function parseFields(value: unknown, path: string, issues: ValidationIssue[]): DepartmentDraftFields | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: '必须是对象' });
    return undefined;
  }
  rejectUnknown(value, FIELD_KEYS, path, issues);
  const siteId = parseObjectRef(value.siteId, `${path}.siteId`, issues);
  const parentId =
    value.parentId === undefined ? undefined : parseObjectRef(value.parentId, `${path}.parentId`, issues);
  const code = requireString(value.code, `${path}.code`, 1, 64, issues);
  const name = requireString(value.name, `${path}.name`, 1, 200, issues);
  if (siteId === undefined || code === undefined || name === undefined) return undefined;
  return parentId === undefined ? { siteId, code, name } : { siteId, parentId, code, name };
}

function parseEvidenceIds(value: unknown, path: string, issues: ValidationIssue[]): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path, message: '必须是数组' });
    return undefined;
  }
  if (value.length < 1 || value.length > 500) {
    issues.push({ path, message: '元素个数必须在 1..500 之间' });
    return undefined;
  }
  const ids: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const id = requireUuid(value[index], `${path}[${index}]`, issues);
    if (id !== undefined) ids.push(id);
  }
  return ids.length === value.length ? ids : undefined;
}

function parsePayload(value: unknown, issues: ValidationIssue[]): CreateDraftPayload | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: '$.payload', message: '必须是对象' });
    return undefined;
  }
  rejectUnknown(value, PAYLOAD_KEYS, '$.payload', issues);
  const target =
    value.target === undefined ? undefined : parseObjectRef(value.target, '$.payload.target', issues);
  const fields = parseFields(value.fields, '$.payload.fields', issues);
  const sourceEvidenceRevisionIds = parseEvidenceIds(
    value.sourceEvidenceRevisionIds,
    '$.payload.sourceEvidenceRevisionIds',
    issues,
  );
  const policyRevisionId = requireUuid(value.policyRevisionId, '$.payload.policyRevisionId', issues);
  if (fields === undefined || sourceEvidenceRevisionIds === undefined || policyRevisionId === undefined) {
    return undefined;
  }
  return target === undefined
    ? { fields, sourceEvidenceRevisionIds, policyRevisionId }
    : { target, fields, sourceEvidenceRevisionIds, policyRevisionId };
}

export function parseCreateDraftRequest(raw: unknown): ParseResult {
  const issues: ValidationIssue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: '请求体必须是 JSON 对象' }] };
  }
  rejectUnknown(raw, ROOT_KEYS, '$', issues);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `必须等于 "${SCHEMA_VERSION}"` });
  }
  const idempotencyKey = requireString(raw.idempotencyKey, '$.idempotencyKey', 1, 128, issues);
  const businessDate = requireDate(raw.businessDate, '$.businessDate', issues);
  const reason = requireString(raw.reason, '$.reason', 1, 2000, issues);
  const approvalRef =
    raw.approvalRef === undefined ? undefined : requireUuid(raw.approvalRef, '$.approvalRef', issues);
  const dependencySnapshotId =
    raw.dependencySnapshotId === undefined
      ? undefined
      : requireUuid(raw.dependencySnapshotId, '$.dependencySnapshotId', issues);
  const payload = parsePayload(raw.payload, issues);

  if (issues.length > 0) return { ok: false, issues };
  if (idempotencyKey === undefined || businessDate === undefined || reason === undefined || payload === undefined) {
    return { ok: false, issues: [{ path: '$', message: '请求体解析失败' }] };
  }

  const value: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    ...(approvalRef === undefined ? {} : { approvalRef }),
    ...(dependencySnapshotId === undefined ? {} : { dependencySnapshotId }),
    payload,
  };
  return { ok: true, value };
}

export interface StoredCommandReceipt {
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface DepartmentDraftRecord {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
  readonly siteId: string;
  readonly parentId: string | null;
  readonly code: string;
  readonly name: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly policyRevisionId: string;
  readonly sourceEvidenceRevisionIds: readonly string[];
  readonly createdAt: string;
}

export interface DepartmentDraftRepository {
  findReceipt(idempotencyKey: string): Promise<StoredCommandReceipt | null>;
  saveReceipt(idempotencyKey: string, receipt: StoredCommandReceipt, draft: DepartmentDraftRecord): Promise<void>;
}

export class InMemoryDepartmentDraftRepository implements DepartmentDraftRepository {
  private readonly receipts = new Map<string, StoredCommandReceipt>();
  private readonly drafts = new Map<string, DepartmentDraftRecord>();

  async findReceipt(idempotencyKey: string): Promise<StoredCommandReceipt | null> {
    return this.receipts.get(idempotencyKey) ?? null;
  }

  async saveReceipt(
    idempotencyKey: string,
    receipt: StoredCommandReceipt,
    draft: DepartmentDraftRecord,
  ): Promise<void> {
    this.receipts.set(idempotencyKey, receipt);
    this.drafts.set(draft.draftId, draft);
  }

  async getDraft(draftId: string): Promise<DepartmentDraftRecord | null> {
    return this.drafts.get(draftId) ?? null;
  }

  get draftCount(): number {
    return this.drafts.size;
  }
}

export interface MasterDataPorts {
  policyRevisionExists(policyRevisionId: string): Promise<boolean>;
  resolveReference(
    objectType: 'site' | 'department',
    ref: ObjectRef,
  ): Promise<{ readonly currentVersion: number } | null>;
  findUnavailableEvidence(revisionIds: readonly string[]): Promise<readonly string[]>;
}

export interface HandlerDeps {
  readonly repo: DepartmentDraftRepository;
  readonly ports: MasterDataPorts;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',');
    return `{${body}}`;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  return 'null';
}

function fingerprintOf(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

function fail(
  status: number,
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): HandlerOutcome {
  return { ok: false, status, body: { error: { code, message, details } } };
}

export function createDepartmentCreateDraftHandler(deps: HandlerDeps): CreateDraftHandler {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handle(input: unknown): Promise<HandlerOutcome> {
    const parsed = parseCreateDraftRequest(input);
    if (!parsed.ok) {
      return fail(400, 'INVALID_REQUEST', '请求参数校验失败', { issues: parsed.issues });
    }
    const request = parsed.value;
    const fingerprint = fingerprintOf(request);

    try {
      const existing = await deps.repo.findReceipt(request.idempotencyKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return fail(409, 'IDEMPOTENCY_CONFLICT', '相同幂等键提交了不同请求内容', {
            idempotencyKey: request.idempotencyKey,
          });
        }
        return {
          ok: true,
          status: 200,
          body: {
            status: 'completed',
            receipt: { ...existing.response.receipt, replayed: true },
            result: existing.response.result,
          },
        };
      }

      const policyExists = await deps.ports.policyRevisionExists(request.payload.policyRevisionId);
      if (!policyExists) {
        return fail(422, 'POLICY_REVISION_NOT_FOUND', '主数据维护政策修订不存在', {
          policyRevisionId: request.payload.policyRevisionId,
        });
      }

      const missingEvidence = await deps.ports.findUnavailableEvidence(
        request.payload.sourceEvidenceRevisionIds,
      );
      if (missingEvidence.length > 0) {
        return fail(422, 'EVIDENCE_NOT_ACCESSIBLE', '证据文件修订不可访问或未完成上传', {
          missingEvidenceRevisionIds: [...missingEvidence],
        });
      }

      const references: Array<{ objectType: 'site' | 'department'; path: string; ref: ObjectRef }> = [
        { objectType: 'site', path: 'payload.fields.siteId', ref: request.payload.fields.siteId },
      ];
      if (request.payload.fields.parentId) {
        references.push({
          objectType: 'department',
          path: 'payload.fields.parentId',
          ref: request.payload.fields.parentId,
        });
      }
      if (request.payload.target) {
        references.push({ objectType: 'department', path: 'payload.target', ref: request.payload.target });
      }

      for (const entry of references) {
        const resolved = await deps.ports.resolveReference(entry.objectType, entry.ref);
        if (!resolved) {
          return fail(422, 'REFERENCE_NOT_FOUND', `引用对象不存在：${entry.path}`, {
            path: entry.path,
            objectId: entry.ref.id,
          });
        }
        if (resolved.currentVersion !== entry.ref.expectedVersion) {
          return fail(409, 'REFERENCE_STALE', `引用对象版本已变化：${entry.path}`, {
            path: entry.path,
            objectId: entry.ref.id,
            expectedVersion: entry.ref.expectedVersion,
            currentVersion: resolved.currentVersion,
          });
        }
      }

      const completedAt = now().toISOString();
      const draftId = newId();
      const target = request.payload.target;
      const changeKind: ChangeKind = target ? 'amend' : 'create';
      const affectedObjects: AffectedObject[] = [
        target
          ? {
              objectType: REGISTERED_OBJECT_TYPE,
              objectId: target.id,
              version: target.expectedVersion + 1,
            }
          : { objectType: REGISTERED_OBJECT_TYPE, objectId: draftId, version: 1 },
      ];

      const response: CreateDraftResponse = {
        status: 'completed',
        receipt: {
          receiptId: newId(),
          commandCode: COMMAND_CODE,
          idempotencyKey: request.idempotencyKey,
          resultKind: 'draft',
          completedAt,
          replayed: false,
          affectedObjects,
        },
        result: { draftId, draftVersion: 1, changeKind },
      };

      await deps.repo.saveReceipt(
        request.idempotencyKey,
        { fingerprint, response },
        {
          draftId,
          draftVersion: 1,
          changeKind,
          siteId: request.payload.fields.siteId.id,
          parentId: request.payload.fields.parentId ? request.payload.fields.parentId.id : null,
          code: request.payload.fields.code,
          name: request.payload.fields.name,
          businessDate: request.businessDate,
          reason: request.reason,
          policyRevisionId: request.payload.policyRevisionId,
          sourceEvidenceRevisionIds: [...request.payload.sourceEvidenceRevisionIds],
          createdAt: completedAt,
        },
      );

      return { ok: true, status: 200, body: response };
    } catch (error) {
      return fail(500, 'INTERNAL_ERROR', '服务内部错误', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  };
}
