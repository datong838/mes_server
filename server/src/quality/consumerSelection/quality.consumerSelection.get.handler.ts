/**
 * API: quality.consumerSelection.get
 * Module: M-quality (domain: quality)
 *
 * 纯读取已准备的“消费者选择校验草稿”。响应严格遵循冻结契约
 * `cloud/contracts/schemas/quality.consumerSelection.get.response.schema.json`，
 * 并且该调用没有任何业务/物理副作用
 * (`validation_only_no_business_or_physical_effect`)。
 *
 * 分层（因任务卡写域限制而合并在同一文件内）：
 *   handler : 入参校验 + 编排 + 错误码映射
 *   service : projectDraft（存储记录 -> 契约响应）
 *   repo    : ConsumerSelectionReadRepo（提供内存实现）
 *
 * 幂等性：同一 draftId + includeIntent 的重复调用返回逐字节一致的结果
 * （readAt 取自草稿快照，而非读取时刻）。
 */

export const API_ID = 'quality.consumerSelection.get';

export const DRAFT_TYPE = 'quality_consumption_selection';
export const TARGET_REQUEST_VERSION = 'u21-quality-scope-caller.1';
export const EFFECT = 'validation_only_no_business_or_physical_effect';
export const MAX_PROOFS = 1000;

export const TARGET_COMMAND_CODES = [
  'inventory.moveLocation',
  'inventory.issueReserved',
  'inventory.returnMaterial',
  'material.transferCustody',
  'material.reverseCustodyTransfer',
  'production.submitReport',
  'production.submitAutomatedReport',
  'delivery.postShipment',
  'return.receiveIsolated',
  'return.dispose',
] as const;

export type TargetCommandCode = (typeof TARGET_COMMAND_CODES)[number];
export type Outcome = 'passed' | 'failed' | 'incomplete';
export type DraftType = typeof DRAFT_TYPE;
export type TargetRequestVersion = typeof TARGET_REQUEST_VERSION;
export type Effect = typeof EFFECT;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const DRAFT_VERSION_RE = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;

const REQUEST_KEYS = ['draftId', 'includeIntent'] as const;
const RESPONSE_KEYS = [
  'draftType',
  'draftId',
  'draftRevisionId',
  'draftVersion',
  'draftContentDigest',
  'intentDigest',
  'targetCommandCode',
  'targetCommandRevisionId',
  'targetRequestVersion',
  'validationReportId',
  'dependencySnapshotId',
  'outcome',
  'expiresAt',
  'proofs',
  'effect',
  'readAt',
] as const;
const PROOF_KEYS = [
  'consumerClientKey',
  'validationReportId',
  'dependencySetId',
  'parameterSchemaId',
  'inputDigest',
  'scopeDigest',
  'setDigest',
] as const;
const PROOF_UUID_KEYS = ['validationReportId', 'dependencySetId', 'parameterSchemaId'] as const;
const PROOF_DIGEST_KEYS = ['inputDigest', 'scopeDigest', 'setDigest'] as const;

/* ------------------------------------------------------------------ types */

export interface ConsumerSelectionProof {
  consumerClientKey: string;
  validationReportId: string;
  dependencySetId: string;
  parameterSchemaId: string;
  inputDigest: string;
  scopeDigest: string;
  setDigest: string;
}

export interface ConsumerSelectionGetRequest {
  draftId: string;
  includeIntent: boolean;
}

export interface ConsumerSelectionGetResponse {
  draftType: DraftType;
  draftId: string;
  draftRevisionId: string;
  draftVersion: string;
  draftContentDigest: string;
  intentDigest?: string;
  targetCommandCode: TargetCommandCode;
  targetCommandRevisionId: string;
  targetRequestVersion: TargetRequestVersion;
  validationReportId: string;
  dependencySnapshotId: string;
  outcome: Outcome;
  expiresAt: string;
  proofs: ConsumerSelectionProof[];
  effect: Effect;
  readAt: string;
}

/** 草稿持久化记录（repo 的读取单元）。 */
export interface ConsumerSelectionDraftRecord {
  draftType: DraftType;
  draftId: string;
  draftRevisionId: string;
  draftVersion: string;
  draftContentDigest: string;
  intentDigest: string;
  targetCommandCode: TargetCommandCode;
  targetCommandRevisionId: string;
  targetRequestVersion: TargetRequestVersion;
  validationReportId: string;
  dependencySnapshotId: string;
  outcome: Outcome;
  expiresAt: string;
  proofs: ConsumerSelectionProof[];
  readAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_RECORD_CORRUPT'
  | 'INTERNAL_REPO_FAILURE'
  | 'RESPONSE_SELF_CHECK_FAILED';

export interface ApiError {
  code: ErrorCode;
  message: string;
  status: number;
  details?: Record<string, unknown>;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export interface ConsumerSelectionReadRepo {
  findById(draftId: string): Promise<ConsumerSelectionDraftRecord | undefined>;
}

/* ------------------------------------------------------------- primitives */

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX64_RE.test(value);
}

export function isMicrosecondIso(value: unknown): value is string {
  return typeof value === 'string' && TIMESTAMP_RE.test(value) && !Number.isNaN(Date.parse(value));
}

export function isValidDraftVersion(value: unknown): value is string {
  if (typeof value !== 'string' || !DRAFT_VERSION_RE.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed >= 1n && parsed <= BIGINT_MAX;
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTargetCommandCode(value: unknown): value is TargetCommandCode {
  return typeof value === 'string' && (TARGET_COMMAND_CODES as readonly string[]).includes(value);
}

function isOutcome(value: unknown): value is Outcome {
  return value === 'passed' || value === 'failed' || value === 'incomplete';
}

/** Date -> 契约要求的微秒精度 UTC 时间戳（6 位小数 + Z）。 */
export function toMicrosecondIso(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 23)}000Z`;
}

/* ------------------------------------------------------- request validation */

export function validateRequest(input: unknown): Result<ConsumerSelectionGetRequest> {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'request body must be a JSON object',
        status: 400,
        details: { issues: [{ path: '$', reason: 'expected object' }] },
      },
    };
  }

  const issues: Array<{ path: string; reason: string }> = [];

  for (const key of Object.keys(input)) {
    if (!(REQUEST_KEYS as readonly string[]).includes(key)) {
      issues.push({ path: `$.${key}`, reason: 'unknown property (additionalProperties: false)' });
    }
  }

  const draftId = input['draftId'];
  const includeIntent = input['includeIntent'];

  if (!isUuid(draftId)) {
    issues.push({ path: '$.draftId', reason: 'required, must be a string in uuid format' });
  }
  if (typeof includeIntent !== 'boolean') {
    issues.push({ path: '$.includeIntent', reason: 'required, must be a boolean' });
  }

  if (issues.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'request failed schema validation for quality.consumerSelection.get',
        status: 400,
        details: { issues },
      },
    };
  }

  return { ok: true, value: { draftId: draftId as string, includeIntent: includeIntent as boolean } };
}

/* ------------------------------------------------------ response validation */

function validateProofList(value: unknown, issues: string[], path: string): void {
  if (!Array.isArray(value)) {
    issues.push(`${path}: expected array`);
    return;
  }
  if (value.length > MAX_PROOFS) {
    issues.push(`${path}: maxItems ${MAX_PROOFS} exceeded (got ${value.length})`);
  }
  const seen = new Set<string>();
  value.forEach((item: unknown, index: number) => {
    const at = `${path}[${index}]`;
    if (!isPlainObject(item)) {
      issues.push(`${at}: expected object`);
      return;
    }
    for (const key of Object.keys(item)) {
      if (!(PROOF_KEYS as readonly string[]).includes(key)) {
        issues.push(`${at}.${key}: unknown property`);
      }
    }
    const clientKey = item['consumerClientKey'];
    if (typeof clientKey !== 'string' || clientKey.length < 1 || clientKey.length > 128) {
      issues.push(`${at}.consumerClientKey: must be a string of length 1..128`);
    }
    for (const key of PROOF_UUID_KEYS) {
      if (!isUuid(item[key])) issues.push(`${at}.${key}: must be a uuid`);
    }
    for (const key of PROOF_DIGEST_KEYS) {
      if (!isHex64(item[key])) issues.push(`${at}.${key}: must be 64 lowercase hex chars`);
    }
    const fingerprint = JSON.stringify(item);
    if (seen.has(fingerprint)) {
      issues.push(`${at}: duplicate proof (uniqueItems)`);
    } else {
      seen.add(fingerprint);
    }
  });
}

export function validateResponse(
  value: unknown,
): { ok: true; value: ConsumerSelectionGetResponse } | { ok: false; issues: string[] } {
  if (!isPlainObject(value)) {
    return { ok: false, issues: ['$: expected object'] };
  }

  const issues: string[] = [];

  for (const key of Object.keys(value)) {
    if (!(RESPONSE_KEYS as readonly string[]).includes(key)) {
      issues.push(`$.${key}: unknown property (additionalProperties: false)`);
    }
  }

  if (value['draftType'] !== DRAFT_TYPE) {
    issues.push(`$.draftType: must equal "${DRAFT_TYPE}"`);
  }
  if (!isUuid(value['draftId'])) issues.push('$.draftId: must be a uuid');
  if (!isUuid(value['draftRevisionId'])) issues.push('$.draftRevisionId: must be a uuid');
  if (!isValidDraftVersion(value['draftVersion'])) {
    issues.push('$.draftVersion: must be a positive BIGINT decimal string');
  }
  if (!isHex64(value['draftContentDigest'])) {
    issues.push('$.draftContentDigest: must be 64 lowercase hex chars');
  }
  if (value['intentDigest'] !== undefined && !isHex64(value['intentDigest'])) {
    issues.push('$.intentDigest: must be 64 lowercase hex chars when present');
  }
  if (!isTargetCommandCode(value['targetCommandCode'])) {
    issues.push('$.targetCommandCode: value not in enum');
  }
  if (!isUuid(value['targetCommandRevisionId'])) {
    issues.push('$.targetCommandRevisionId: must be a uuid');
  }
  if (value['targetRequestVersion'] !== TARGET_REQUEST_VERSION) {
    issues.push(`$.targetRequestVersion: must equal "${TARGET_REQUEST_VERSION}"`);
  }
  if (!isUuid(value['validationReportId'])) issues.push('$.validationReportId: must be a uuid');
  if (!isUuid(value['dependencySnapshotId'])) issues.push('$.dependencySnapshotId: must be a uuid');
  if (!isOutcome(value['outcome'])) {
    issues.push('$.outcome: must be one of passed|failed|incomplete');
  }
  if (!isMicrosecondIso(value['expiresAt'])) {
    issues.push('$.expiresAt: must be a microsecond-precision UTC date-time');
  }
  if (!isMicrosecondIso(value['readAt'])) {
    issues.push('$.readAt: must be a microsecond-precision UTC date-time');
  }
  if (value['effect'] !== EFFECT) {
    issues.push(`$.effect: must equal "${EFFECT}"`);
  }
  validateProofList(value['proofs'], issues, '$.proofs');

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: value as unknown as ConsumerSelectionGetResponse };
}

/** 校验持久化记录是否满足冻结响应契约（防脏数据外泄）。 */
export function validateDraftRecord(record: ConsumerSelectionDraftRecord): string[] {
  const checked = validateResponse(projectDraft(record, true));
  const issues: string[] = checked.ok ? [] : checked.issues.slice();
  if (!isHex64(record.intentDigest)) {
    issues.push('record.intentDigest: must be 64 lowercase hex chars');
  }
  return issues;
}

/* --------------------------------------------------------- service (投影) */

function copyProof(proof: ConsumerSelectionProof): ConsumerSelectionProof {
  return {
    consumerClientKey: proof.consumerClientKey,
    validationReportId: proof.validationReportId,
    dependencySetId: proof.dependencySetId,
    parameterSchemaId: proof.parameterSchemaId,
    inputDigest: proof.inputDigest,
    scopeDigest: proof.scopeDigest,
    setDigest: proof.setDigest,
  };
}

export function projectDraft(
  record: ConsumerSelectionDraftRecord,
  includeIntent: boolean,
): ConsumerSelectionGetResponse {
  const response: ConsumerSelectionGetResponse = {
    draftType: record.draftType,
    draftId: record.draftId,
    draftRevisionId: record.draftRevisionId,
    draftVersion: record.draftVersion,
    draftContentDigest: record.draftContentDigest,
    targetCommandCode: record.targetCommandCode,
    targetCommandRevisionId: record.targetCommandRevisionId,
    targetRequestVersion: record.targetRequestVersion,
    validationReportId: record.validationReportId,
    dependencySnapshotId: record.dependencySnapshotId,
    outcome: record.outcome,
    expiresAt: record.expiresAt,
    proofs: record.proofs.map(copyProof),
    effect: EFFECT,
    readAt: record.readAt,
  };
  if (includeIntent) {
    response.intentDigest = record.intentDigest;
  }
  return response;
}

/* ------------------------------------------------------------- repo (内存) */

function cloneRecord(record: ConsumerSelectionDraftRecord): ConsumerSelectionDraftRecord {
  return {
    draftType: record.draftType,
    draftId: record.draftId,
    draftRevisionId: record.draftRevisionId,
    draftVersion: record.draftVersion,
    draftContentDigest: record.draftContentDigest,
    intentDigest: record.intentDigest,
    targetCommandCode: record.targetCommandCode,
    targetCommandRevisionId: record.targetCommandRevisionId,
    targetRequestVersion: record.targetRequestVersion,
    validationReportId: record.validationReportId,
    dependencySnapshotId: record.dependencySnapshotId,
    outcome: record.outcome,
    expiresAt: record.expiresAt,
    proofs: record.proofs.map(copyProof),
    readAt: record.readAt,
  };
}

export function createInMemoryConsumerSelectionReadRepo(
  seed: readonly ConsumerSelectionDraftRecord[] = [],
): ConsumerSelectionReadRepo {
  const store = new Map<string, ConsumerSelectionDraftRecord>();
  for (const record of seed) {
    store.set(record.draftId, cloneRecord(record));
  }
  return {
    async findById(draftId: string): Promise<ConsumerSelectionDraftRecord | undefined> {
      const found = store.get(draftId);
      return found === undefined ? undefined : cloneRecord(found);
    },
  };
}

/* ----------------------------------------------------------------- handler */

export interface ConsumerSelectionGetHandlerDeps {
  repo: ConsumerSelectionReadRepo;
}

export type ConsumerSelectionGetHandler = (
  input: unknown,
) => Promise<Result<ConsumerSelectionGetResponse>>;

export function createConsumerSelectionGetHandler(
  deps: ConsumerSelectionGetHandlerDeps,
): ConsumerSelectionGetHandler {
  const { repo } = deps;

  return async function consumerSelectionGet(
    input: unknown,
  ): Promise<Result<ConsumerSelectionGetResponse>> {
    const parsed = validateRequest(input);
    if (!parsed.ok) return parsed;

    const { draftId, includeIntent } = parsed.value;

    let record: ConsumerSelectionDraftRecord | undefined;
    try {
      record = await repo.findById(draftId);
    } catch (cause) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_REPO_FAILURE',
          message: 'failed to load consumer selection draft',
          status: 500,
          details: { draftId, cause: cause instanceof Error ? cause.message : String(cause) },
        },
      };
    }

    if (record === undefined) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: `consumer selection draft ${draftId} was not found`,
          status: 404,
          details: { draftId },
        },
      };
    }

    const recordIssues = validateDraftRecord(record);
    if (recordIssues.length > 0) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_RECORD_CORRUPT',
          message: 'stored draft violates the frozen response contract',
          status: 500,
          details: { draftId, issues: recordIssues },
        },
      };
    }

    const response = projectDraft(record, includeIntent);
    const selfCheck = validateResponse(response);
    if (!selfCheck.ok) {
      return {
        ok: false,
        error: {
          code: 'RESPONSE_SELF_CHECK_FAILED',
          message: 'projected response violates the frozen response contract',
          status: 500,
          details: { draftId, issues: selfCheck.issues },
        },
      };
    }

    return { ok: true, value: selfCheck.value };
  };
}

/* -------------------------------------------------------------- test util */

const DEFAULT_RECORD: Omit<ConsumerSelectionDraftRecord, 'draftId'> = {
  draftType: DRAFT_TYPE,
  draftRevisionId: '11111111-1111-4111-8111-111111111111',
  draftVersion: '42',
  draftContentDigest: 'a1'.repeat(32),
  intentDigest: 'b2'.repeat(32),
  targetCommandCode: 'inventory.moveLocation',
  targetCommandRevisionId: '22222222-2222-4222-8222-222222222222',
  targetRequestVersion: TARGET_REQUEST_VERSION,
  validationReportId: '33333333-3333-4333-8333-333333333333',
  dependencySnapshotId: '44444444-4444-4444-8444-444444444444',
  outcome: 'passed',
  expiresAt: '2024-05-01T01:00:00.000000Z',
  proofs: [
    {
      consumerClientKey: 'mes-client-1',
      validationReportId: '55555555-5555-4555-8555-555555555555',
      dependencySetId: '66666666-6666-4666-8666-666666666666',
      parameterSchemaId: '77777777-7777-4777-8777-777777777777',
      inputDigest: 'c3'.repeat(32),
      scopeDigest: 'd4'.repeat(32),
      setDigest: 'e5'.repeat(32),
    },
  ],
  readAt: '2024-05-01T00:00:00.000000Z',
};

/** 构造一个契约合法的草稿记录（测试/夹具用），可局部覆盖。 */
export function buildDraftRecord(
  overrides: Partial<ConsumerSelectionDraftRecord> & { draftId: string },
): ConsumerSelectionDraftRecord {
  const proofs = overrides.proofs ?? DEFAULT_RECORD.proofs;
  return {
    draftType: overrides.draftType ?? DEFAULT_RECORD.draftType,
    draftId: overrides.draftId,
    draftRevisionId: overrides.draftRevisionId ?? DEFAULT_RECORD.draftRevisionId,
    draftVersion: overrides.draftVersion ?? DEFAULT_RECORD.draftVersion,
    draftContentDigest: overrides.draftContentDigest ?? DEFAULT_RECORD.draftContentDigest,
    intentDigest: overrides.intentDigest ?? DEFAULT_RECORD.intentDigest,
    targetCommandCode: overrides.targetCommandCode ?? DEFAULT_RECORD.targetCommandCode,
    targetCommandRevisionId:
      overrides.targetCommandRevisionId ?? DEFAULT_RECORD.targetCommandRevisionId,
    targetRequestVersion: overrides.targetRequestVersion ?? DEFAULT_RECORD.targetRequestVersion,
    validationReportId: overrides.validationReportId ?? DEFAULT_RECORD.validationReportId,
    dependencySnapshotId: overrides.dependencySnapshotId ?? DEFAULT_RECORD.dependencySnapshotId,
    outcome: overrides.outcome ?? DEFAULT_RECORD.outcome,
    expiresAt: overrides.expiresAt ?? DEFAULT_RECORD.expiresAt,
    proofs: proofs.map(copyProof),
    readAt: overrides.readAt ?? DEFAULT_RECORD.readAt,
  };
}
