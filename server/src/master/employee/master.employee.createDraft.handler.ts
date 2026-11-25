/**
 * master.employee.createDraft
 *
 * 创建员工档案草稿（employee_archive_draft）。
 *
 * 分层（同文件内显式分区）：
 *  - validation：按冻结契约 master.employee.createDraft.request.schema.json 做入参校验
 *  - service：幂等编排 + 草稿创建/修订
 *  - repo：内存实现（可替换为真实 DB 适配器）
 *
 * 契约约束：
 *  - schemaVersion = 'u22-employee-archive441.design.1'
 *  - commandCode  = 'master.employee.createDraft'
 *  - profileCode  = 'producer441/master.employee.createDraft'
 *  - 响应 status 固定 'completed'，requestDigest 为 64 位小写 hex
 *  - 本命令不得创建任职管控、不得改有效任职/历史劳动薪资、不得授账号或工作资格
 */
import { createHash, randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u22-employee-archive441.design.1' as const;
export const COMMAND_CODE = 'master.employee.createDraft' as const;
export const PROFILE_CODE = 'producer441/master.employee.createDraft' as const;

const INT64_MAX_DECIMAL = '9223372036854775807';
const TOP_LEVEL_KEYS = ['schemaVersion', 'commandCode', 'profileCode', 'idempotencyKey', 'business'] as const;
const BUSINESS_KEYS = ['businessDate', 'reason', 'payload'] as const;
const PAYLOAD_KEYS = ['target', 'fields', 'sourceEvidenceRevisionIds'] as const;
const FIELDS_KEYS = ['code', 'name', 'departmentId', 'hiredOn'] as const;
const REFERENCE_KEYS = ['id', 'expectedVersion'] as const;
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_PATTERN = /^[1-9][0-9]*$/;

/* ------------------------------------------------------------------ *
 * 公共类型
 * ------------------------------------------------------------------ */

export type CreateDraftChangeKind = 'create' | 'amend';

export interface EmployeeDraftResult {
  readonly kind: 'employee_archive_draft';
  readonly draftId: string;
  readonly draftVersion: string;
  readonly draftRevisionId: string;
  readonly employeeId: string | null;
  readonly employeeVersion: string | null;
  readonly assignmentControlCreated: false;
  readonly employmentAssignmentsChanged: false;
  readonly historicalLaborOrPayrollRewritten: false;
  readonly accountOrQualificationGranted: false;
  readonly changeKind: CreateDraftChangeKind;
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly profileCode: typeof PROFILE_CODE;
  readonly status: 'completed';
  readonly actualReceiptId: string;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly completedAt: string;
  readonly result: EmployeeDraftResult;
}

export type CreateDraftErrorCode =
  | 'VALIDATION_FAILED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'VERSION_CONFLICT';

export interface CreateDraftErrorBody {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly profileCode: typeof PROFILE_CODE;
  readonly status: 'failed';
  readonly errorCode: CreateDraftErrorCode;
  readonly message: string;
  readonly issues: readonly string[];
  readonly idempotencyKey: string | null;
  readonly occurredAt: string;
}

export type CreateDraftOutcome =
  | { readonly ok: true; readonly httpStatus: 200; readonly body: CreateDraftResponse }
  | { readonly ok: false; readonly httpStatus: number; readonly error: CreateDraftErrorBody };

/* ------------------------------------------------------------------ *
 * repo：内存实现（数据访问层）
 * ------------------------------------------------------------------ */

export interface EmployeeDraftRecord {
  readonly employeeId: string;
  readonly version: string;
  readonly draftId: string;
  readonly draftVersion: string;
  readonly draftRevisionId: string;
  readonly code: string;
  readonly name: string;
  readonly departmentId: string;
  readonly hiredOn: string | null;
  readonly updatedAt: string;
}

interface ReceiptRecord {
  readonly actualReceiptId: string;
  readonly requestDigest: string;
  readonly response: CreateDraftResponse;
}

export class EmployeeDraftRepo {
  private readonly drafts = new Map<string, EmployeeDraftRecord>();
  private readonly receipts = new Map<string, ReceiptRecord>();

  findDraftByEmployeeId(employeeId: string): EmployeeDraftRecord | undefined {
    return this.drafts.get(employeeId);
  }

  saveDraft(record: EmployeeDraftRecord): void {
    this.drafts.set(record.employeeId, record);
  }

  findReceipt(idempotencyKey: string): ReceiptRecord | undefined {
    return this.receipts.get(idempotencyKey);
  }

  saveReceipt(idempotencyKey: string, receipt: ReceiptRecord): void {
    this.receipts.set(idempotencyKey, receipt);
  }

  listDrafts(): readonly EmployeeDraftRecord[] {
    return [...this.drafts.values()];
  }
}

/* ------------------------------------------------------------------ *
 * validation：入参校验
 * ------------------------------------------------------------------ */

export class CreateDraftValidationError extends Error {
  public readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`request validation failed: ${issues.join('; ')}`);
    this.name = 'CreateDraftValidationError';
    this.issues = [...issues];
  }
}

interface Reference {
  readonly id: string;
  readonly expectedVersion: string;
}

interface NormalizedFields {
  readonly code: string;
  readonly name: string;
  readonly departmentId: Reference;
  readonly hiredOn: string | null;
}

export interface NormalizedCreateDraftRequest {
  readonly idempotencyKey: string;
  readonly businessDate: string | null;
  readonly reason: string | null;
  readonly target: Reference;
  readonly fields: NormalizedFields;
  readonly sourceEvidenceRevisionIds: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: string[],
): void {
  const allowedSet = new Set<string>(allowed);
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) {
      continue;
    }
    if (!allowedSet.has(key)) {
      issues.push(`${path}.${key} is not an allowed property`);
    }
  }
}

function compareDecimal(left: string, right: string): number {
  if (left.length !== right.length) {
    return left.length < right.length ? -1 : 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function isValidVersionString(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length < 1 || value.length > 19) {
    return false;
  }
  if (!DECIMAL_PATTERN.test(value)) {
    return false;
  }
  return compareDecimal(value, INT64_MAX_DECIMAL) <= 0;
}

function incrementDecimal(value: string): string | null {
  const digits = value.split('');
  let index = digits.length - 1;
  while (index >= 0) {
    const current = digits[index];
    if (current === undefined) {
      break;
    }
    if (current === '9') {
      digits[index] = '0';
      index -= 1;
      continue;
    }
    digits[index] = String(Number(current) + 1);
    const next = digits.join('');
    return compareDecimal(next, INT64_MAX_DECIMAL) <= 0 ? next : null;
  }
  return null;
}

function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

function readReference(value: unknown, path: string, issues: string[]): Reference | null {
  if (!isPlainObject(value)) {
    issues.push(`${path} is required and must be an object`);
    return null;
  }
  checkAllowedKeys(value, REFERENCE_KEYS, path, issues);
  let id = '';
  if (typeof value.id !== 'string' || !UUID_PATTERN.test(value.id)) {
    issues.push(`${path}.id must be a uuid`);
  } else {
    id = value.id;
  }
  let expectedVersion = '';
  if (!isValidVersionString(value.expectedVersion)) {
    issues.push(`${path}.expectedVersion must be an int64 decimal string`);
  } else {
    expectedVersion = value.expectedVersion;
  }
  if (id === '' || expectedVersion === '') {
    return null;
  }
  return { id, expectedVersion };
}

function readFields(value: unknown, path: string, issues: string[]): NormalizedFields | null {
  if (!isPlainObject(value)) {
    issues.push(`${path} is required and must be an object`);
    return null;
  }
  checkAllowedKeys(value, FIELDS_KEYS, path, issues);

  let code = '';
  if (typeof value.code !== 'string' || value.code.length < 1 || value.code.length > 64) {
    issues.push(`${path}.code must be a string of 1..64 characters`);
  } else {
    code = value.code;
  }

  let name = '';
  if (typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 200) {
    issues.push(`${path}.name must be a string of 1..200 characters`);
  } else {
    name = value.name;
  }

  const departmentId = readReference(value.departmentId, `${path}.departmentId`, issues);

  let hiredOn: string | null = null;
  if (value.hiredOn !== undefined) {
    if (!isValidDateString(value.hiredOn)) {
      issues.push(`${path}.hiredOn must be an ISO date (YYYY-MM-DD)`);
    } else {
      hiredOn = value.hiredOn;
    }
  }

  if (code === '' || name === '' || departmentId === null) {
    return null;
  }
  return { code, name, departmentId, hiredOn };
}

function readEvidenceRevisionIds(
  value: unknown,
  path: string,
  issues: string[],
): string[] {
  if (!Array.isArray(value)) {
    issues.push(`${path} is required and must be an array`);
    return [];
  }
  if (value.length < 1 || value.length > 500) {
    issues.push(`${path} must contain 1..500 items`);
    return [];
  }
  const out: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = value[index];
    if (typeof item !== 'string' || item.length < 1 || item.length > 128) {
      issues.push(`${path}[${index}] must be a non-empty string of at most 128 characters`);
      continue;
    }
    out.push(item);
  }
  return out;
}

function extractIdempotencyKey(raw: unknown): string | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const value = raw.idempotencyKey;
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) {
    return null;
  }
  return value;
}

export function validateCreateDraftRequest(raw: unknown): NormalizedCreateDraftRequest {
  if (!isPlainObject(raw)) {
    throw new CreateDraftValidationError(['request must be a JSON object']);
  }

  const issues: string[] = [];
  checkAllowedKeys(raw, TOP_LEVEL_KEYS, 'request', issues);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push(`request.schemaVersion must equal "${SCHEMA_VERSION}"`);
  }
  if (raw.commandCode !== COMMAND_CODE) {
    issues.push(`request.commandCode must equal "${COMMAND_CODE}"`);
  }
  if (raw.profileCode !== PROFILE_CODE) {
    issues.push(`request.profileCode must equal "${PROFILE_CODE}"`);
  }

  let idempotencyKey = '';
  if (typeof raw.idempotencyKey !== 'string' || raw.idempotencyKey.length < 1 || raw.idempotencyKey.length > 128) {
    issues.push('request.idempotencyKey must be a string of 1..128 characters');
  } else {
    idempotencyKey = raw.idempotencyKey;
  }

  let businessDate: string | null = null;
  let reason: string | null = null;
  let target: Reference | null = null;
  let fields: NormalizedFields | null = null;
  let sourceEvidenceRevisionIds: string[] = [];

  const business = raw.business;
  if (!isPlainObject(business)) {
    issues.push('request.business is required and must be an object');
  } else {
    checkAllowedKeys(business, BUSINESS_KEYS, 'request.business', issues);

    if (business.businessDate !== undefined) {
      if (!isValidDateString(business.businessDate)) {
        issues.push('request.business.businessDate must be an ISO date (YYYY-MM-DD)');
      } else {
        businessDate = business.businessDate;
      }
    }

    if (business.reason !== undefined) {
      if (
        typeof business.reason !== 'string' ||
        business.reason.length < 1 ||
        business.reason.length > 2000
      ) {
        issues.push('request.business.reason must be a string of 1..2000 characters');
      } else {
        reason = business.reason;
      }
    }

    const payload = business.payload;
    if (!isPlainObject(payload)) {
      issues.push('request.business.payload is required and must be an object');
    } else {
      checkAllowedKeys(payload, PAYLOAD_KEYS, 'request.business.payload', issues);
      target = readReference(payload.target, 'request.business.payload.target', issues);
      fields = readFields(payload.fields, 'request.business.payload.fields', issues);
      sourceEvidenceRevisionIds = readEvidenceRevisionIds(
        payload.sourceEvidenceRevisionIds,
        'request.business.payload.sourceEvidenceRevisionIds',
        issues,
      );
    }
  }

  if (issues.length > 0) {
    throw new CreateDraftValidationError(issues);
  }
  if (target === null || fields === null) {
    throw new CreateDraftValidationError([
      'request.business.payload.target and request.business.payload.fields are required',
    ]);
  }

  return { idempotencyKey, businessDate, reason, target, fields, sourceEvidenceRevisionIds };
}

/* ------------------------------------------------------------------ *
 * 摘要工具
 * ------------------------------------------------------------------ */

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const members = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${members.join(',')}}`;
}

export function computeRequestDigest(normalized: NormalizedCreateDraftRequest): string {
  return createHash('sha256').update(canonicalize(normalized), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ *
 * service + handler
 * ------------------------------------------------------------------ */

export interface CreateDraftHandlerOptions {
  readonly repo?: EmployeeDraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type CreateDraftHandler = (request: unknown) => CreateDraftOutcome;

function buildFailure(
  httpStatus: number,
  errorCode: CreateDraftErrorCode,
  message: string,
  issues: readonly string[],
  idempotencyKey: string | null,
  occurredAt: string,
): CreateDraftOutcome {
  return {
    ok: false,
    httpStatus,
    error: {
      schemaVersion: SCHEMA_VERSION,
      commandCode: COMMAND_CODE,
      profileCode: PROFILE_CODE,
      status: 'failed',
      errorCode,
      message,
      issues,
      idempotencyKey,
      occurredAt,
    },
  };
}

export function createCreateDraftHandler(options: CreateDraftHandlerOptions = {}): CreateDraftHandler {
  const repo = options.repo ?? new EmployeeDraftRepo();
  const now = options.now ?? ((): Date => new Date());
  const newId = options.newId ?? ((): string => randomUUID());

  return function handleCreateDraft(request: unknown): CreateDraftOutcome {
    const occurredAt = now().toISOString();

    // 1) 入参校验
    let normalized: NormalizedCreateDraftRequest;
    try {
      normalized = validateCreateDraftRequest(request);
    } catch (error) {
      if (error instanceof CreateDraftValidationError) {
        return buildFailure(
          400,
          'VALIDATION_FAILED',
          '请求参数不符合 master.employee.createDraft 契约',
          error.issues,
          extractIdempotencyKey(request),
          occurredAt,
        );
      }
      throw error;
    }

    // 2) 幂等判定
    const requestDigest = computeRequestDigest(normalized);
    const existingReceipt = repo.findReceipt(normalized.idempotencyKey);
    if (existingReceipt !== undefined) {
      if (existingReceipt.requestDigest === requestDigest) {
        return { ok: true, httpStatus: 200, body: existingReceipt.response };
      }
      return buildFailure(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        '同一幂等键已用于不同内容的请求',
        [`idempotencyKey=${normalized.idempotencyKey} 已绑定请求摘要 ${existingReceipt.requestDigest}`],
        normalized.idempotencyKey,
        occurredAt,
      );
    }

    // 3) 业务执行
    const target = normalized.target;
    const current = repo.findDraftByEmployeeId(target.id);
    let result: EmployeeDraftResult;

    if (current === undefined) {
      const draftId = newId();
      const draftRevisionId = newId();
      result = {
        kind: 'employee_archive_draft',
        draftId,
        draftVersion: '1',
        draftRevisionId,
        employeeId: null,
        employeeVersion: null,
        assignmentControlCreated: false,
        employmentAssignmentsChanged: false,
        historicalLaborOrPayrollRewritten: false,
        accountOrQualificationGranted: false,
        changeKind: 'create',
      };
      repo.saveDraft({
        employeeId: target.id,
        version: '1',
        draftId,
        draftVersion: '1',
        draftRevisionId,
        code: normalized.fields.code,
        name: normalized.fields.name,
        departmentId: normalized.fields.departmentId.id,
        hiredOn: normalized.fields.hiredOn,
        updatedAt: occurredAt,
      });
    } else {
      if (compareDecimal(current.version, target.expectedVersion) !== 0) {
        return buildFailure(
          409,
          'VERSION_CONFLICT',
          '目标档案版本与 expectedVersion 不一致',
          [`expectedVersion=${target.expectedVersion}，当前版本=${current.version}`],
          normalized.idempotencyKey,
          occurredAt,
        );
      }
      const nextVersion = incrementDecimal(current.version);
      if (nextVersion === null) {
        return buildFailure(
          409,
          'VERSION_CONFLICT',
          '档案版本号已耗尽',
          [`当前版本=${current.version}`],
          normalized.idempotencyKey,
          occurredAt,
        );
      }
      const draftRevisionId = newId();
      result = {
        kind: 'employee_archive_draft',
        draftId: current.draftId,
        draftVersion: nextVersion,
        draftRevisionId,
        employeeId: current.employeeId,
        employeeVersion: nextVersion,
        assignmentControlCreated: false,
        employmentAssignmentsChanged: false,
        historicalLaborOrPayrollRewritten: false,
        accountOrQualificationGranted: false,
        changeKind: 'amend',
      };
      repo.saveDraft({
        employeeId: current.employeeId,
        version: nextVersion,
        draftId: current.draftId,
        draftVersion: nextVersion,
        draftRevisionId,
        code: normalized.fields.code,
        name: normalized.fields.name,
        departmentId: normalized.fields.departmentId.id,
        hiredOn: normalized.fields.hiredOn,
        updatedAt: occurredAt,
      });
    }

    // 4) 回执落库（幂等重放返回同一条回执）
    const actualReceiptId = newId();
    const body: CreateDraftResponse = {
      schemaVersion: SCHEMA_VERSION,
      commandCode: COMMAND_CODE,
      profileCode: PROFILE_CODE,
      status: 'completed',
      actualReceiptId,
      idempotencyKey: normalized.idempotencyKey,
      requestDigest,
      completedAt: occurredAt,
      result,
    };
    repo.saveReceipt(normalized.idempotencyKey, { actualReceiptId, requestDigest, response: body });
    return { ok: true, httpStatus: 200, body };
  };
}

const defaultHandler: CreateDraftHandler = createCreateDraftHandler();

export const handleCreateDraft: CreateDraftHandler = (request: unknown): CreateDraftOutcome =>
  defaultHandler(request);
