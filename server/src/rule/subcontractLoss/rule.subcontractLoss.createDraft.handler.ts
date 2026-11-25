import { randomUUID } from 'node:crypto';

/** 命令编码（与契约 rule.subcontractLoss.createDraft 一致） */
export const COMMAND_CODE = 'rule.subcontractLoss.createDraft' as const;
/** 请求 schema 版本（冻结） */
export const REQUEST_SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
/** 参数族（冻结） */
export const PARAMETER_FAMILY = 'subcontractLoss' as const;
/** 结果类型（冻结） */
export const RESULT_KIND = 'native_rule_authored' as const;

const MAX_I64 = 9223372036854775807n;
const BIGINT_STRING_PATTERN = /^(?:[1-9][0-9]{0,18})$/;
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const RATE_PATTERN = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/;
const QUANTITY_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_DECIMAL_PATTERN = /^0(?:\.0{1,6})?$/;

export type RecognitionBasis = 'measured' | 'approved_theoretical';
export type QualityResponsibility = 'supplier' | 'customer' | 'shared_contract';

const RECOGNITION_VALUES: readonly RecognitionBasis[] = ['measured', 'approved_theoretical'];
const QUALITY_RESPONSIBILITY_VALUES: readonly QualityResponsibility[] = [
  'supplier',
  'customer',
  'shared_contract',
];

/* ------------------------------------------------------------------ */
/* 错误码                                                              */
/* ------------------------------------------------------------------ */

export type RuleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'UNSUPPORTED_PARAMETER_FAMILY';

const STATUS_BY_CODE: Record<RuleErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  MISSING_IDEMPOTENCY_KEY: 400,
  IDEMPOTENCY_CONFLICT: 409,
  VERSION_CONFLICT: 409,
  UNSUPPORTED_SCHEMA_VERSION: 400,
  UNSUPPORTED_PARAMETER_FAMILY: 400,
};

export class RuleCommandError extends Error {
  readonly code: RuleErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: RuleErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = details;
    Object.setPrototypeOf(this, RuleCommandError.prototype);
  }
}

export interface CommandErrorBody {
  error: {
    code: RuleErrorCode | 'INTERNAL_ERROR';
    message: string;
    status: number;
    details?: Record<string, unknown>;
  };
}

export function toErrorBody(error: unknown): CommandErrorBody {
  if (error instanceof RuleCommandError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        status: error.status,
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  return {
    error: {
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : '未知错误',
      status: 500,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export interface AbsoluteMaximumLoss {
  value: string;
  uomId: string;
}

export interface CompensationPolicyRevisionRef {
  id: string;
  expectedVersion: number;
}

export interface SubcontractLossParameters {
  maximumLossRate: string;
  absoluteMaximumLoss: AbsoluteMaximumLoss;
  recognition: RecognitionBasis;
  qualityResponsibility: QualityResponsibility;
  compensationPolicyRevision: CompensationPolicyRevisionRef;
}

export interface RuleDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface SubcontractLossScope {
  legalEntityIds?: string[];
  [key: string]: unknown;
}

export interface SubcontractLossCreateDraftRequest {
  schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: typeof PARAMETER_FAMILY;
    definition: RuleDefinitionRef;
    profileAdoptionId?: string;
    engineManifestRevisionId?: string;
    parameters: SubcontractLossParameters;
    scope?: SubcontractLossScope;
  };
}

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

type JsonRecord = Record<string, unknown>;

const REQUEST_KEYS = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'] as const;
const PAYLOAD_KEYS = [
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
  'scope',
] as const;
const DEFINITION_KEYS = ['id', 'expectedVersion'] as const;
const PARAMETER_KEYS = [
  'maximumLossRate',
  'absoluteMaximumLoss',
  'recognition',
  'qualityResponsibility',
  'compensationPolicyRevision',
] as const;
const ABSOLUTE_LOSS_KEYS = ['value', 'uomId'] as const;
const COMPENSATION_KEYS = ['id', 'expectedVersion'] as const;

function invalid(message: string, details?: Record<string, unknown>): RuleCommandError {
  return new RuleCommandError('INVALID_ARGUMENT', message, details);
}

function asRecord(value: unknown, path: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(`${path} 必须是对象`, { field: path });
  }
  return value as JsonRecord;
}

function assertAllowedKeys(record: JsonRecord, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path} 包含未声明字段: ${key}`, { field: `${path}.${key}` });
    }
  }
}

function requireString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw invalid(`${field} 必须是字符串`, { field });
  }
  if (value.length < min || value.length > max) {
    throw invalid(`${field} 长度必须在 ${min}~${max} 之间`, { field, length: value.length });
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid(`${field} 必须是 uuid`, { field });
  }
  return value;
}

function requireBigIntString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !BIGINT_STRING_PATTERN.test(value)) {
    throw invalid(`${field} 必须是正 BIGINT 十进制字符串`, { field });
  }
  if (BigInt(value) > MAX_I64) {
    throw invalid(`${field} 超出 BIGINT 上界 9223372036854775807`, { field });
  }
  return value;
}

function requireBusinessDate(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw invalid(`${field} 必须是 YYYY-MM-DD 字符串`, { field });
  }
  const matched = BUSINESS_DATE_PATTERN.exec(value);
  if (!matched) {
    throw invalid(`${field} 必须符合 YYYY-MM-DD`, { field });
  }
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw invalid(`${field} 不是合法日历日期`, { field, value });
  }
  return value;
}

function requireEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`${field} 取值必须为 ${allowed.join(' | ')}`, { field });
  }
  return value as T;
}

function requireDecimal(
  value: unknown,
  field: string,
  pattern: RegExp,
  mustBePositive: boolean,
): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw invalid(`${field} 不是合法的十进制字符串`, { field });
  }
  if (mustBePositive && ZERO_DECIMAL_PATTERN.test(value)) {
    throw invalid(`${field} 必须严格大于 0`, { field, value });
  }
  return value;
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw invalid(`${field} 必须是 >= 1 的整数`, { field });
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* 请求解析（严格模式，additionalProperties=false）                     */
/* ------------------------------------------------------------------ */

export interface ParsedRequest {
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  definition: RuleDefinitionRef;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters: SubcontractLossParameters;
  scope: SubcontractLossScope;
}

function parseIdempotencyKey(value: unknown): string {
  if (value === undefined || value === null || (typeof value === 'string' && value.length === 0)) {
    throw new RuleCommandError('MISSING_IDEMPOTENCY_KEY', 'idempotencyKey 必填', {
      field: 'idempotencyKey',
    });
  }
  return requireString(value, 'idempotencyKey', 1, 128);
}

function parseParameters(input: unknown): SubcontractLossParameters {
  const record = asRecord(input, 'payload.parameters');
  assertAllowedKeys(record, PARAMETER_KEYS, 'payload.parameters');

  const maximumLossRate = requireDecimal(
    record.maximumLossRate,
    'payload.parameters.maximumLossRate',
    RATE_PATTERN,
    false,
  );

  const lossRecord = asRecord(record.absoluteMaximumLoss, 'payload.parameters.absoluteMaximumLoss');
  assertAllowedKeys(lossRecord, ABSOLUTE_LOSS_KEYS, 'payload.parameters.absoluteMaximumLoss');
  const absoluteMaximumLoss: AbsoluteMaximumLoss = {
    value: requireDecimal(
      lossRecord.value,
      'payload.parameters.absoluteMaximumLoss.value',
      QUANTITY_PATTERN,
      true,
    ),
    uomId: requireUuid(lossRecord.uomId, 'payload.parameters.absoluteMaximumLoss.uomId'),
  };

  const recognition = requireEnum(
    record.recognition,
    'payload.parameters.recognition',
    RECOGNITION_VALUES,
  );
  const qualityResponsibility = requireEnum(
    record.qualityResponsibility,
    'payload.parameters.qualityResponsibility',
    QUALITY_RESPONSIBILITY_VALUES,
  );

  const compensationRecord = asRecord(
    record.compensationPolicyRevision,
    'payload.parameters.compensationPolicyRevision',
  );
  assertAllowedKeys(
    compensationRecord,
    COMPENSATION_KEYS,
    'payload.parameters.compensationPolicyRevision',
  );
  const compensationPolicyRevision: CompensationPolicyRevisionRef = {
    id: requireUuid(
      compensationRecord.id,
      'payload.parameters.compensationPolicyRevision.id',
    ),
    expectedVersion: requirePositiveInteger(
      compensationRecord.expectedVersion,
      'payload.parameters.compensationPolicyRevision.expectedVersion',
    ),
  };

  return { maximumLossRate, absoluteMaximumLoss, recognition, qualityResponsibility, compensationPolicyRevision };
}

function parseScope(input: unknown): SubcontractLossScope {
  if (input === undefined || input === null) {
    return {};
  }
  const record = asRecord(input, 'payload.scope');
  const scope = { ...record } as SubcontractLossScope;
  const legalEntityIds = record.legalEntityIds;
  if (legalEntityIds !== undefined) {
    if (!Array.isArray(legalEntityIds) || legalEntityIds.length === 0) {
      throw invalid('payload.scope.legalEntityIds 必须是非空数组', {
        field: 'payload.scope.legalEntityIds',
      });
    }
    const ids = legalEntityIds.map((item, index) =>
      requireUuid(item, `payload.scope.legalEntityIds[${index}]`),
    );
    if (new Set(ids).size !== ids.length) {
      throw invalid('payload.scope.legalEntityIds 不允许重复', {
        field: 'payload.scope.legalEntityIds',
      });
    }
    scope.legalEntityIds = ids;
  }
  return scope;
}

export function parseCreateDraftRequest(input: unknown): ParsedRequest {
  const root = asRecord(input, 'request');
  assertAllowedKeys(root, REQUEST_KEYS, 'request');

  if (root.schemaVersion !== REQUEST_SCHEMA_VERSION) {
    throw new RuleCommandError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `schemaVersion 必须为 ${REQUEST_SCHEMA_VERSION}`,
      { field: 'schemaVersion', received: root.schemaVersion },
    );
  }

  const idempotencyKey = parseIdempotencyKey(root.idempotencyKey);
  const businessDate = requireBusinessDate(root.businessDate, 'businessDate');
  const reason = requireString(root.reason, 'reason', 1, 2000);

  const payload = asRecord(root.payload, 'payload');
  assertAllowedKeys(payload, PAYLOAD_KEYS, 'payload');
  if (payload.parameterFamily !== PARAMETER_FAMILY) {
    throw new RuleCommandError(
      'UNSUPPORTED_PARAMETER_FAMILY',
      `parameterFamily 必须为 ${PARAMETER_FAMILY}`,
      { field: 'payload.parameterFamily', received: payload.parameterFamily },
    );
  }

  const definitionRecord = asRecord(payload.definition, 'payload.definition');
  assertAllowedKeys(definitionRecord, DEFINITION_KEYS, 'payload.definition');
  const definition: RuleDefinitionRef = {
    id: requireUuid(definitionRecord.id, 'payload.definition.id'),
    expectedVersion: requireBigIntString(
      definitionRecord.expectedVersion,
      'payload.definition.expectedVersion',
    ),
  };

  const profileAdoptionId =
    payload.profileAdoptionId === undefined
      ? undefined
      : requireUuid(payload.profileAdoptionId, 'payload.profileAdoptionId');
  const engineManifestRevisionId =
    payload.engineManifestRevisionId === undefined
      ? undefined
      : requireUuid(payload.engineManifestRevisionId, 'payload.engineManifestRevisionId');

  const parameters = parseParameters(payload.parameters);
  const scope = parseScope(payload.scope);

  return {
    idempotencyKey,
    businessDate,
    reason,
    definition,
    profileAdoptionId,
    engineManifestRevisionId,
    parameters,
    scope,
  };
}

/* ------------------------------------------------------------------ */
/* 仓储（内存实现，供 handler 编排）                                    */
/* ------------------------------------------------------------------ */

export interface RuleRecord {
  ruleId: string;
  latestRevisionId: string;
  latestVersion: bigint;
  controlId: string;
  controlVersion: bigint;
  status: 'draft';
  updatedAt: string;
}

interface IdempotencyRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface RuleStore {
  readonly rules: Map<string, RuleRecord>;
  readonly idempotency: Map<string, IdempotencyRecord>;
}

export function createRuleStore(): RuleStore {
  return { rules: new Map<string, RuleRecord>(), idempotency: new Map<string, IdempotencyRecord>() };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as JsonRecord;
    const sorted: JsonRecord = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

function fingerprintOf(parsed: ParsedRequest): string {
  return JSON.stringify(
    canonicalize({
      businessDate: parsed.businessDate,
      reason: parsed.reason,
      definition: parsed.definition,
      profileAdoptionId: parsed.profileAdoptionId ?? null,
      engineManifestRevisionId: parsed.engineManifestRevisionId ?? null,
      parameters: parsed.parameters,
      scope: parsed.scope,
    }),
  );
}

function formatMicroseconds(date: Date): string {
  const iso = date.toISOString();
  const dotIndex = iso.indexOf('.');
  if (dotIndex < 0) {
    return `${iso.slice(0, iso.length - 1)}.000000Z`;
  }
  return `${iso.slice(0, dotIndex)}${iso.slice(dotIndex, iso.length - 1)}000Z`;
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

export interface HandlerDependencies {
  store?: RuleStore;
  now?: () => Date;
  newId?: () => string;
}

export interface CommandMeta {
  actorId?: string;
}

export type CreateDraftHandler = (
  input: unknown,
  meta?: CommandMeta,
) => Promise<CreateDraftResponse>;

export function createSubcontractLossCreateDraftHandler(
  deps: HandlerDependencies = {},
): CreateDraftHandler {
  const store = deps.store ?? createRuleStore();
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handleCreateDraft(input: unknown): Promise<CreateDraftResponse> {
    // 1) 入参校验（冻结 schema，additionalProperties=false）
    const parsed = parseCreateDraftRequest(input);
    const fingerprint = fingerprintOf(parsed);

    // 2) 幂等：同 key 同内容 → 原样重放；同 key 异内容 → 冲突
    const cached = store.idempotency.get(parsed.idempotencyKey);
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new RuleCommandError(
          'IDEMPOTENCY_CONFLICT',
          '同一 idempotencyKey 携带了不同的请求内容',
          { idempotencyKey: parsed.idempotencyKey },
        );
      }
      return {
        status: 'completed',
        receipt: { ...cached.response.receipt, replayed: true },
        result: { ...cached.response.result },
      };
    }

    // 3) 业务：CAS 校验 + 生成草稿修订
    const completedAt = formatMicroseconds(now());
    const expectedVersion = BigInt(parsed.definition.expectedVersion);
    const existing = store.rules.get(parsed.definition.id);
    if (existing && existing.latestVersion !== expectedVersion) {
      throw new RuleCommandError(
        'VERSION_CONFLICT',
        '规则版本已变化，请重新读取后再提交',
        {
          ruleId: parsed.definition.id,
          expectedVersion: parsed.definition.expectedVersion,
          actualVersion: existing.latestVersion.toString(),
        },
      );
    }

    const baseVersion = existing ? existing.latestVersion : expectedVersion;
    const committedVersion = baseVersion + 1n;
    const controlVersion = existing ? existing.controlVersion + 1n : 1n;
    const ruleRevisionId = newId();
    const controlId = existing ? existing.controlId : newId();

    const record: RuleRecord = {
      ruleId: parsed.definition.id,
      latestRevisionId: ruleRevisionId,
      latestVersion: committedVersion,
      controlId,
      controlVersion,
      status: 'draft',
      updatedAt: completedAt,
    };
    store.rules.set(parsed.definition.id, record);

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: parsed.idempotencyKey,
        completedAt,
        resultKind: RESULT_KIND,
        replayed: false,
        affectedObjects: [
          {
            objectType: 'business_rule_revision',
            objectId: ruleRevisionId,
            revisionRef: { kind: 'cas', committedVersion: committedVersion.toString() },
          },
          {
            objectType: 'rule_revision_control',
            objectId: controlId,
            revisionRef: { kind: 'cas', committedVersion: controlVersion.toString() },
          },
        ],
      },
      result: { ruleRevisionId, ruleVersion: committedVersion.toString() },
    };

    store.idempotency.set(parsed.idempotencyKey, { fingerprint, response });
    return response;
  };
}

/** 默认单例 handler（进程内默认仓储） */
export const handleSubcontractLossCreateDraft: CreateDraftHandler =
  createSubcontractLossCreateDraftHandler();
