/**
 * rule.profileAdoption.createDraft —— 155 采纳专用候选草稿登记（登记 ≠ 执行许可）。
 *
 * 分层职责：
 *   handler : 入参校验（冻结 schema）+ 幂等去重 + 错误码映射
 *   service : execute() 内做审批核验 / 依赖快照可用性 / capture 齐备性阻断 / CAS 版本推进
 *   repo    : ProfileAdoptionDraftRepo 接口 + InMemory 实现（测试与本地联调）
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.profileAdoption.createDraft' as const;
export const SCHEMA_VERSION = 'u21-rule-profile-adoption.1' as const;
export const MAX_BIGINT_VERSION = 9223372036854775807n;
export const MAX_SOURCE_EVIDENCE_ITEMS = 500;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DECIMAL_VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const ISO_DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'APPROVAL_REF_INVALID'
  | 'CAPTURE_INCOMPLETE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'VERSION_OVERFLOW'
  | 'DEFINITION_NOT_FOUND'
  | 'DEPENDENCY_SNAPSHOT_UNAVAILABLE';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_REQUEST: 422,
  APPROVAL_REF_INVALID: 403,
  CAPTURE_INCOMPLETE: 409,
  IDEMPOTENCY_CONFLICT: 409,
  VERSION_CONFLICT: 409,
  VERSION_OVERFLOW: 409,
  DEFINITION_NOT_FOUND: 404,
  DEPENDENCY_SNAPSHOT_UNAVAILABLE: 409,
};

export class RuleProfileAdoptionError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, details: unknown = undefined) {
    super(message);
    this.name = 'RuleProfileAdoptionError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = details;
  }
}

export interface CreateDraftDefinition {
  id: string;
  expectedVersion: string;
}

export interface CreateDraftPayload {
  definition: CreateDraftDefinition;
  profileRevisionId: string;
  profileContentDigest: string;
  draftPolicyRevisionId: string;
  sourceEvidenceRevisionIds: string[];
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: CreateDraftPayload;
}

export interface CreateDraftAffectedObject {
  objectType: 'domain_draft';
  objectId: string;
  revisionRef: { kind: 'cas'; committedVersion: string };
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: CreateDraftAffectedObject[];
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export type CreateDraftValidationResult =
  | { ok: true; value: CreateDraftRequest }
  | { ok: false; issues: ValidationIssue[] };

export interface CreateDraftErrorBody {
  code: ErrorCode;
  message: string;
  details: unknown;
}

export type CreateDraftHandlerResult =
  | { ok: true; status: 200; response: CreateDraftResponse }
  | { ok: false; status: number; error: CreateDraftErrorBody };

/* ------------------------------- 校验层 ------------------------------- */

interface StringRule {
  minLength?: number;
  maxLength?: number;
}

const TOP_LEVEL_ALLOWED: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);

const TOP_LEVEL_REQUIRED: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
];

const PAYLOAD_ALLOWED: ReadonlySet<string> = new Set([
  'definition',
  'profileRevisionId',
  'profileContentDigest',
  'draftPolicyRevisionId',
  'sourceEvidenceRevisionIds',
]);

const PAYLOAD_REQUIRED: readonly string[] = [
  'definition',
  'profileRevisionId',
  'profileContentDigest',
  'draftPolicyRevisionId',
  'sourceEvidenceRevisionIds',
];

const DEFINITION_ALLOWED: ReadonlySet<string> = new Set(['id', 'expectedVersion']);
const DEFINITION_REQUIRED: readonly string[] = ['id', 'expectedVersion'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readObject(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  allowed: ReadonlySet<string>,
  required: readonly string[],
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      issues.push({ path: `${path}.${key}`, message: 'must NOT have additional properties' });
    }
  }
  for (const key of required) {
    if (value[key] === undefined) {
      issues.push({ path: `${path}.${key}`, message: 'must have required property' });
    }
  }
  return value;
}

function readString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  rule: StringRule = {},
): string {
  const raw = source[key];
  if (raw === undefined) {
    return '';
  }
  if (typeof raw !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return '';
  }
  let valid = true;
  if (rule.minLength !== undefined && raw.length < rule.minLength) {
    issues.push({ path, message: `must NOT have fewer than ${rule.minLength} characters` });
    valid = false;
  }
  if (rule.maxLength !== undefined && raw.length > rule.maxLength) {
    issues.push({ path, message: `must NOT have more than ${rule.maxLength} characters` });
    valid = false;
  }
  return valid ? raw : '';
}

function readOptionalString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
): string | undefined {
  const raw = source[key];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  return raw;
}

function readUuidArray(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
  maxItems: number,
): string[] {
  const raw = source[key];
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    issues.push({ path, message: 'must be an array' });
    return [];
  }
  if (raw.length > maxItems) {
    issues.push({ path, message: `must NOT have more than ${maxItems} items` });
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const item: unknown = raw[index];
    if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
      issues.push({ path: `${path}[${index}]`, message: 'must match format "uuid"' });
      continue;
    }
    if (seen.has(item)) {
      issues.push({ path: `${path}[${index}]`, message: 'must NOT contain duplicate items' });
      continue;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function isIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** 正 BIGINT 十进制字符串（等价于冻结 schema 中的超长 pattern，附加数值上界校验）。 */
export function isValidVersion(value: string): boolean {
  if (!DECIMAL_VERSION_PATTERN.test(value)) {
    return false;
  }
  return BigInt(value) <= MAX_BIGINT_VERSION;
}

/** CAS 推进一格；越界返回 undefined。 */
export function advanceVersion(version: string): string | undefined {
  if (!isValidVersion(version)) {
    return undefined;
  }
  const next = BigInt(version) + 1n;
  if (next > MAX_BIGINT_VERSION) {
    return undefined;
  }
  return next.toString();
}

export function validateCreateDraftRequest(input: unknown): CreateDraftValidationResult {
  const issues: ValidationIssue[] = [];
  const root = readObject(input, '$', issues, TOP_LEVEL_ALLOWED, TOP_LEVEL_REQUIRED);
  if (root === undefined) {
    return { ok: false, issues };
  }

  if (root.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must be equal to constant "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readString(root, 'idempotencyKey', '$.idempotencyKey', issues, {
    minLength: 1,
    maxLength: 128,
  });

  const businessDate = readString(root, 'businessDate', '$.businessDate', issues, {
    minLength: 10,
    maxLength: 10,
  });
  if (businessDate !== '' && !isIsoDate(businessDate)) {
    issues.push({ path: '$.businessDate', message: 'must match format "date"' });
  }

  const reason = readString(root, 'reason', '$.reason', issues, { minLength: 1, maxLength: 2000 });

  const approvalRef = readOptionalString(root, 'approvalRef', '$.approvalRef', issues);
  if (approvalRef !== undefined && !UUID_PATTERN.test(approvalRef)) {
    issues.push({ path: '$.approvalRef', message: 'must match format "uuid"' });
  }

  const dependencySnapshotId = readOptionalString(
    root,
    'dependencySnapshotId',
    '$.dependencySnapshotId',
    issues,
  );
  if (dependencySnapshotId !== undefined && !UUID_PATTERN.test(dependencySnapshotId)) {
    issues.push({ path: '$.dependencySnapshotId', message: 'must match format "uuid"' });
  }

  let definitionId = '';
  let expectedVersion = '';
  let profileRevisionId = '';
  let profileContentDigest = '';
  let draftPolicyRevisionId = '';
  let sourceEvidenceRevisionIds: string[] = [];

  const payloadRaw = readObject(root.payload, '$.payload', issues, PAYLOAD_ALLOWED, PAYLOAD_REQUIRED);
  if (payloadRaw !== undefined) {
    const definitionRaw = readObject(
      payloadRaw.definition,
      '$.payload.definition',
      issues,
      DEFINITION_ALLOWED,
      DEFINITION_REQUIRED,
    );
    if (definitionRaw !== undefined) {
      definitionId = readString(definitionRaw, 'id', '$.payload.definition.id', issues, {});
      if (definitionId !== '' && !UUID_PATTERN.test(definitionId)) {
        issues.push({ path: '$.payload.definition.id', message: 'must match format "uuid"' });
      }
      expectedVersion = readString(
        definitionRaw,
        'expectedVersion',
        '$.payload.definition.expectedVersion',
        issues,
        { minLength: 1, maxLength: 19 },
      );
      if (expectedVersion !== '' && !isValidVersion(expectedVersion)) {
        issues.push({
          path: '$.payload.definition.expectedVersion',
          message: 'must be a positive BIGINT decimal string',
        });
      }
    }

    profileRevisionId = readString(payloadRaw, 'profileRevisionId', '$.payload.profileRevisionId', issues, {});
    if (profileRevisionId !== '' && !UUID_PATTERN.test(profileRevisionId)) {
      issues.push({ path: '$.payload.profileRevisionId', message: 'must match format "uuid"' });
    }

    profileContentDigest = readString(
      payloadRaw,
      'profileContentDigest',
      '$.payload.profileContentDigest',
      issues,
      {},
    );
    if (profileContentDigest !== '' && !SHA256_HEX_PATTERN.test(profileContentDigest)) {
      issues.push({
        path: '$.payload.profileContentDigest',
        message: 'must match pattern "^[0-9a-f]{64}$"',
      });
    }

    draftPolicyRevisionId = readString(
      payloadRaw,
      'draftPolicyRevisionId',
      '$.payload.draftPolicyRevisionId',
      issues,
      {},
    );
    if (draftPolicyRevisionId !== '' && !UUID_PATTERN.test(draftPolicyRevisionId)) {
      issues.push({ path: '$.payload.draftPolicyRevisionId', message: 'must match format "uuid"' });
    }

    sourceEvidenceRevisionIds = readUuidArray(
      payloadRaw,
      'sourceEvidenceRevisionIds',
      '$.payload.sourceEvidenceRevisionIds',
      issues,
      MAX_SOURCE_EVIDENCE_ITEMS,
    );
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const value: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      definition: { id: definitionId, expectedVersion },
      profileRevisionId,
      profileContentDigest,
      draftPolicyRevisionId,
      sourceEvidenceRevisionIds,
    },
  };
  if (approvalRef !== undefined) {
    value.approvalRef = approvalRef;
  }
  if (dependencySnapshotId !== undefined) {
    value.dependencySnapshotId = dependencySnapshotId;
  }
  return { ok: true, value };
}

/* ------------------------------- 数据访问 ------------------------------- */

export interface ProfileAdoptionDraftRecord {
  receiptId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  draftId: string;
  definitionId: string;
  committedVersion: string;
  businessDate: string;
  completedAt: string;
}

export interface CommitDraftInput {
  record: ProfileAdoptionDraftRecord;
  definitionId: string;
  expectedVersion: string;
  committedVersion: string;
}

export interface ProfileAdoptionDraftRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ProfileAdoptionDraftRecord | undefined>;
  getDefinitionVersion(definitionId: string): Promise<string | undefined>;
  commitDraft(input: CommitDraftInput): Promise<void>;
}

export class InMemoryProfileAdoptionDraftRepo implements ProfileAdoptionDraftRepo {
  private readonly records = new Map<string, ProfileAdoptionDraftRecord>();
  private readonly definitionVersions = new Map<string, string>();

  seedDefinition(definitionId: string, version: string): void {
    this.definitionVersions.set(definitionId, version);
  }

  listRecords(): readonly ProfileAdoptionDraftRecord[] {
    return [...this.records.values()];
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<ProfileAdoptionDraftRecord | undefined> {
    return this.records.get(idempotencyKey);
  }

  async getDefinitionVersion(definitionId: string): Promise<string | undefined> {
    return this.definitionVersions.get(definitionId);
  }

  async commitDraft(input: CommitDraftInput): Promise<void> {
    const existing = this.records.get(input.record.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestFingerprint !== input.record.requestFingerprint) {
        throw new RuleProfileAdoptionError(
          'IDEMPOTENCY_CONFLICT',
          'idempotency key has already been used with a different request',
          { idempotencyKey: input.record.idempotencyKey },
        );
      }
      return;
    }
    const current = this.definitionVersions.get(input.definitionId);
    if (current !== undefined && current !== input.expectedVersion) {
      throw new RuleProfileAdoptionError(
        'VERSION_CONFLICT',
        'profile definition version does not match expectedVersion',
        { definitionId: input.definitionId, expectedVersion: input.expectedVersion, currentVersion: current },
      );
    }
    this.definitionVersions.set(input.definitionId, input.committedVersion);
    this.records.set(input.record.idempotencyKey, input.record);
  }
}

/* ------------------------------- handler ------------------------------- */

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${parts.join(',')}}`;
}

export function fingerprintRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(canonicalize(request)).digest('hex');
}

function failure(code: ErrorCode, message: string, details: unknown = undefined): CreateDraftHandlerResult {
  return { ok: false, status: STATUS_BY_CODE[code], error: { code, message, details } };
}

export interface CreateDraftHandlerDeps {
  repo: ProfileAdoptionDraftRepo;
  now?: () => Date;
  newId?: () => string;
  verifyApprovalRef?: (approvalRef: string) => boolean | Promise<boolean>;
  verifyDependencySnapshot?: (snapshotId: string) => boolean | Promise<boolean>;
  requireCaptureEvidence?: boolean;
}

export type CreateDraftHandler = (input: unknown) => Promise<CreateDraftHandlerResult>;

export function createProfileAdoptionCreateDraftHandler(deps: CreateDraftHandlerDeps): CreateDraftHandler {
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());
  const requireCaptureEvidence = deps.requireCaptureEvidence ?? true;
  const inFlight = new Map<string, Promise<CreateDraftHandlerResult>>();

  const buildResponse = (
    record: ProfileAdoptionDraftRecord,
    replayed: boolean,
  ): CreateDraftResponse => ({
    status: 'completed',
    receipt: {
      receiptId: record.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: record.idempotencyKey,
      resultKind: 'draft',
      completedAt: record.completedAt,
      replayed,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: record.draftId,
          revisionRef: { kind: 'cas', committedVersion: record.committedVersion },
        },
      ],
    },
  });

  const execute = async (request: CreateDraftRequest): Promise<CreateDraftHandlerResult> => {
    const fingerprint = fingerprintRequest(request);

    const existing = await deps.repo.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestFingerprint !== fingerprint) {
        return failure(
          'IDEMPOTENCY_CONFLICT',
          'idempotency key has already been used with a different request',
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return { ok: true, status: 200, response: buildResponse(existing, true) };
    }

    if (request.approvalRef !== undefined && deps.verifyApprovalRef !== undefined) {
      const verified = await deps.verifyApprovalRef(request.approvalRef);
      if (!verified) {
        return failure('APPROVAL_REF_INVALID', 'approvalRef could not be verified by the server', {
          approvalRef: request.approvalRef,
        });
      }
    }

    if (request.dependencySnapshotId !== undefined && deps.verifyDependencySnapshot !== undefined) {
      const available = await deps.verifyDependencySnapshot(request.dependencySnapshotId);
      if (!available) {
        return failure(
          'DEPENDENCY_SNAPSHOT_UNAVAILABLE',
          'dependencySnapshotId is not readable for the current actor',
          { dependencySnapshotId: request.dependencySnapshotId },
        );
      }
    }

    if (requireCaptureEvidence && request.payload.sourceEvidenceRevisionIds.length === 0) {
      return failure(
        'CAPTURE_INCOMPLETE',
        'shared adoption branch capture is incomplete; draft creation is blocked',
        { field: 'payload.sourceEvidenceRevisionIds' },
      );
    }

    const definitionId = request.payload.definition.id;
    const expectedVersion = request.payload.definition.expectedVersion;

    const currentVersion = await deps.repo.getDefinitionVersion(definitionId);
    if (currentVersion === undefined) {
      return failure('DEFINITION_NOT_FOUND', 'profile definition does not exist', { definitionId });
    }
    if (currentVersion !== expectedVersion) {
      return failure(
        'VERSION_CONFLICT',
        'profile definition version does not match expectedVersion',
        { definitionId, expectedVersion, currentVersion },
      );
    }

    const committedVersion = advanceVersion(expectedVersion);
    if (committedVersion === undefined) {
      return failure(
        'VERSION_OVERFLOW',
        'expectedVersion cannot be advanced inside the positive BIGINT range',
        { expectedVersion },
      );
    }

    const record: ProfileAdoptionDraftRecord = {
      receiptId: newId(),
      idempotencyKey: request.idempotencyKey,
      requestFingerprint: fingerprint,
      draftId: newId(),
      definitionId,
      committedVersion,
      businessDate: request.businessDate,
      completedAt: now().toISOString(),
    };

    try {
      await deps.repo.commitDraft({ record, definitionId, expectedVersion, committedVersion });
    } catch (error) {
      if (error instanceof RuleProfileAdoptionError) {
        return failure(error.code, error.message, error.details);
      }
      throw error;
    }

    return { ok: true, status: 200, response: buildResponse(record, false) };
  };

  return async function handleCreateDraft(input: unknown): Promise<CreateDraftHandlerResult> {
    const validation = validateCreateDraftRequest(input);
    if (!validation.ok) {
      return failure(
        'INVALID_REQUEST',
        'request does not satisfy rule.profileAdoption.createDraft.request schema',
        { issues: validation.issues },
      );
    }

    const request = validation.value;
    const key = request.idempotencyKey;
    const pending = inFlight.get(key);
    if (pending !== undefined) {
      return pending;
    }
    const task = execute(request).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, task);
    return task;
  };
}

export const createCreateDraftHandler = createProfileAdoptionCreateDraftHandler;

export function createDefaultCreateDraftHandler(): CreateDraftHandler {
  return createProfileAdoptionCreateDraftHandler({ repo: new InMemoryProfileAdoptionDraftRepo() });
}
