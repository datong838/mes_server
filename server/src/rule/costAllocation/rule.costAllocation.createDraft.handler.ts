/**
 * rule.costAllocation.createDraft
 *
 * 成本归集（parameterFamily=costAllocation）原生规则草稿创建命令。
 * 冻结契约：
 *  - cloud/contracts/schemas/rule.costAllocation.createDraft.request.schema.json
 *  - cloud/contracts/schemas/rule.costAllocation.createDraft.response.schema.json
 *
 * 分层（同文件内收敛）：
 *  - validate：入参校验（错误码 + 字段定位，additionalProperties=false 语义）
 *  - service ：幂等编排（idempotencyKey + 指纹）+ CAS 版本推进（expectedVersion + 1）
 *  - repo    ：幂等回执存取（默认内存实现，可通过依赖注入替换为真实持久层）
 */
import { createHash, randomUUID } from 'node:crypto';

/* =============================== 契约常量 =============================== */

export const COMMAND_CODE = 'rule.costAllocation.createDraft';
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2';
export const PARAMETER_FAMILY = 'costAllocation';
export const RESULT_KIND = 'native_rule_authored';

/** 回执完成时间必须是微秒精度 UTC（契约 pattern）。 */
export const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** 正 BIGINT 上界：9223372036854775807。 */
const MAX_BIGINT = 9223372036854775807n;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const ROOT_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
]);

const DEFINITION_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

/* =============================== 领域类型 =============================== */

export type CostSource = 'material' | 'labor' | 'energy' | 'overhead';
export type DenominatorKind = 'accepted_quantity' | 'processed_quantity' | 'standard_equivalent';
export type WipTreatment = 'carry_forward' | 'approved_equivalent';

export const COST_SOURCES: readonly CostSource[] = ['material', 'labor', 'energy', 'overhead'];
export const DENOMINATOR_KINDS: readonly DenominatorKind[] = [
  'accepted_quantity',
  'processed_quantity',
  'standard_equivalent',
];
export const WIP_TREATMENTS: readonly WipTreatment[] = ['carry_forward', 'approved_equivalent'];

export interface VersionedReference {
  id: string;
  expectedVersion: number;
}

export interface CostAllocationParameters {
  includedSources?: CostSource[];
  denominatorKind?: DenominatorKind;
  denominatorUom?: VersionedReference;
  wipTreatment?: WipTreatment;
  jointProductAllocationRevision?: VersionedReference;
  reworkPolicyRevision?: VersionedReference;
}

export interface CostAllocationDefinition {
  id: string;
  expectedVersion: string;
}

export interface CreateDraftCostAllocationCommand {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: typeof PARAMETER_FAMILY;
    definition: CostAllocationDefinition;
    profileAdoptionId?: string;
    engineManifestRevisionId?: string;
    parameters?: CostAllocationParameters;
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

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftCostAllocationResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: {
    ruleRevisionId: string;
    ruleVersion: string;
  };
}

/* =============================== 错误模型 =============================== */

export type RuleCommandErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_SCHEMA_VERSION'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'INVALID_BUSINESS_DATE'
  | 'INVALID_REASON'
  | 'INVALID_PAYLOAD'
  | 'INVALID_DEFINITION'
  | 'INVALID_PARAMETERS'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_OVERFLOW';

export class RuleCommandError extends Error {
  readonly code: RuleCommandErrorCode;
  readonly httpStatus: number;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: RuleCommandErrorCode,
    message: string,
    httpStatus = 400,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

/* =============================== 基础校验 =============================== */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isPositiveBigintString(value: unknown): value is string {
  if (typeof value !== 'string' || !POSITIVE_BIGINT_RE.test(value)) {
    return false;
  }
  return BigInt(value) <= MAX_BIGINT;
}

function isIsoBusinessDate(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const match = ISO_DATE_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  code: RuleCommandErrorCode,
  field: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new RuleCommandError(code, `未知字段 ${field}.${key}`, 400, { field: `${field}.${key}` });
    }
  }
}

/* =============================== 入参解析 =============================== */

function parseVersionedReference(value: unknown, field: string): VersionedReference {
  if (!isPlainObject(value)) {
    throw new RuleCommandError('INVALID_PARAMETERS', `${field} 必须是对象`, 400, { field });
  }
  const id = value['id'];
  if (!isUuid(id)) {
    throw new RuleCommandError('INVALID_PARAMETERS', `${field}.id 必须是 UUID`, 400, { field: `${field}.id` });
  }
  const expectedVersion = value['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new RuleCommandError('INVALID_PARAMETERS', `${field}.expectedVersion 必须是 >= 1 的整数`, 400, {
      field: `${field}.expectedVersion`,
    });
  }
  return { id, expectedVersion };
}

function parseIncludedSources(value: unknown): CostSource[] {
  const field = 'payload.parameters.includedSources';
  if (!Array.isArray(value)) {
    throw new RuleCommandError('INVALID_PARAMETERS', 'parameters.includedSources 必须是数组', 400, { field });
  }
  if (value.length < 1 || value.length > 500) {
    throw new RuleCommandError('INVALID_PARAMETERS', 'parameters.includedSources 长度必须在 1-500 之间', 400, {
      field,
    });
  }
  const sources: CostSource[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !COST_SOURCES.includes(item as CostSource)) {
      throw new RuleCommandError(
        'INVALID_PARAMETERS',
        `parameters.includedSources 含非法成本来源：${String(item)}`,
        400,
        { field },
      );
    }
    sources.push(item as CostSource);
  }
  return sources;
}

function parseParameters(value: unknown): CostAllocationParameters {
  if (!isPlainObject(value)) {
    throw new RuleCommandError('INVALID_PARAMETERS', 'payload.parameters 必须是对象', 400, {
      field: 'payload.parameters',
    });
  }
  const parameters: CostAllocationParameters = {};

  const includedSources = value['includedSources'];
  if (includedSources !== undefined) {
    parameters.includedSources = parseIncludedSources(includedSources);
  }

  const denominatorKind = value['denominatorKind'];
  if (denominatorKind !== undefined) {
    if (typeof denominatorKind !== 'string' || !DENOMINATOR_KINDS.includes(denominatorKind as DenominatorKind)) {
      throw new RuleCommandError('INVALID_PARAMETERS', 'parameters.denominatorKind 非法', 400, {
        field: 'payload.parameters.denominatorKind',
      });
    }
    parameters.denominatorKind = denominatorKind as DenominatorKind;
  }

  const denominatorUom = value['denominatorUom'];
  if (denominatorUom !== undefined) {
    parameters.denominatorUom = parseVersionedReference(denominatorUom, 'payload.parameters.denominatorUom');
  }

  const wipTreatment = value['wipTreatment'];
  if (wipTreatment !== undefined) {
    if (typeof wipTreatment !== 'string' || !WIP_TREATMENTS.includes(wipTreatment as WipTreatment)) {
      throw new RuleCommandError('INVALID_PARAMETERS', 'parameters.wipTreatment 非法', 400, {
        field: 'payload.parameters.wipTreatment',
      });
    }
    parameters.wipTreatment = wipTreatment as WipTreatment;
  }

  const jointProductAllocationRevision = value['jointProductAllocationRevision'];
  if (jointProductAllocationRevision !== undefined) {
    parameters.jointProductAllocationRevision = parseVersionedReference(
      jointProductAllocationRevision,
      'payload.parameters.jointProductAllocationRevision',
    );
  }

  const reworkPolicyRevision = value['reworkPolicyRevision'];
  if (reworkPolicyRevision !== undefined) {
    parameters.reworkPolicyRevision = parseVersionedReference(
      reworkPolicyRevision,
      'payload.parameters.reworkPolicyRevision',
    );
  }

  return parameters;
}

function parseDefinition(value: unknown): CostAllocationDefinition {
  if (!isPlainObject(value)) {
    throw new RuleCommandError('INVALID_DEFINITION', 'payload.definition 必须是对象', 400, {
      field: 'payload.definition',
    });
  }
  assertKnownKeys(value, DEFINITION_KEYS, 'INVALID_DEFINITION', 'payload.definition');

  const id = value['id'];
  if (!isUuid(id)) {
    throw new RuleCommandError('INVALID_DEFINITION', 'payload.definition.id 必须是 UUID', 400, {
      field: 'payload.definition.id',
    });
  }

  const expectedVersion = value['expectedVersion'];
  if (!isPositiveBigintString(expectedVersion)) {
    throw new RuleCommandError(
      'INVALID_DEFINITION',
      'payload.definition.expectedVersion 必须是正 BIGINT 十进制字符串（不 JS number）',
      400,
      { field: 'payload.definition.expectedVersion' },
    );
  }

  return { id, expectedVersion };
}

/**
 * 严格校验请求体并转换为内部命令对象；任何不合法输入都抛 RuleCommandError。
 */
export function parseCreateDraftCommand(input: unknown): CreateDraftCostAllocationCommand {
  if (!isPlainObject(input)) {
    throw new RuleCommandError('INVALID_REQUEST', '请求体必须是 JSON 对象', 400, { field: 'request' });
  }
  assertKnownKeys(input, ROOT_KEYS, 'INVALID_REQUEST', 'request');

  if (input['schemaVersion'] !== SCHEMA_VERSION) {
    throw new RuleCommandError('INVALID_SCHEMA_VERSION', `schemaVersion 必须为 ${SCHEMA_VERSION}`, 400, {
      field: 'schemaVersion',
    });
  }

  const idempotencyKey = input['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    throw new RuleCommandError('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey 必须是 1-128 字符的字符串', 400, {
      field: 'idempotencyKey',
    });
  }
  if (idempotencyKey.trim().length === 0) {
    throw new RuleCommandError('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey 不允许为纯空白', 400, {
      field: 'idempotencyKey',
    });
  }

  const businessDate = input['businessDate'];
  if (!isIsoBusinessDate(businessDate)) {
    throw new RuleCommandError('INVALID_BUSINESS_DATE', 'businessDate 必须是合法的 YYYY-MM-DD 日期', 400, {
      field: 'businessDate',
    });
  }

  const reason = input['reason'];
  if (typeof reason !== 'string' || reason.length < 1 || reason.length > 2000) {
    throw new RuleCommandError('INVALID_REASON', 'reason 必须是 1-2000 字符的字符串', 400, {
      field: 'reason',
    });
  }
  if (reason.trim().length === 0) {
    throw new RuleCommandError('INVALID_REASON', 'reason 不允许为纯空白', 400, { field: 'reason' });
  }

  const payload = input['payload'];
  if (!isPlainObject(payload)) {
    throw new RuleCommandError('INVALID_PAYLOAD', 'payload 必须是对象', 400, { field: 'payload' });
  }
  if (payload['parameterFamily'] !== PARAMETER_FAMILY) {
    throw new RuleCommandError('INVALID_PAYLOAD', `payload.parameterFamily 必须为 ${PARAMETER_FAMILY}`, 400, {
      field: 'payload.parameterFamily',
    });
  }

  const definition = parseDefinition(payload['definition']);

  const profileAdoptionId = payload['profileAdoptionId'];
  if (profileAdoptionId !== undefined && !isUuid(profileAdoptionId)) {
    throw new RuleCommandError('INVALID_PAYLOAD', 'payload.profileAdoptionId 必须是 UUID', 400, {
      field: 'payload.profileAdoptionId',
    });
  }

  const engineManifestRevisionId = payload['engineManifestRevisionId'];
  if (engineManifestRevisionId !== undefined && !isUuid(engineManifestRevisionId)) {
    throw new RuleCommandError('INVALID_PAYLOAD', 'payload.engineManifestRevisionId 必须是 UUID', 400, {
      field: 'payload.engineManifestRevisionId',
    });
  }

  const rawParameters = payload['parameters'];
  const parameters = rawParameters === undefined ? undefined : parseParameters(rawParameters);

  const command: CreateDraftCostAllocationCommand = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      parameterFamily: PARAMETER_FAMILY,
      definition,
    },
  };

  if (profileAdoptionId !== undefined) {
    command.payload.profileAdoptionId = profileAdoptionId;
  }
  if (engineManifestRevisionId !== undefined) {
    command.payload.engineManifestRevisionId = engineManifestRevisionId;
  }
  if (parameters !== undefined) {
    command.payload.parameters = parameters;
  }

  return command;
}

/* =============================== 幂等指纹 =============================== */

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

function fingerprintOf(command: CreateDraftCostAllocationCommand): string {
  const material = canonicalize({
    schemaVersion: command.schemaVersion,
    businessDate: command.businessDate,
    reason: command.reason,
    payload: command.payload,
  });
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/* =============================== repo 层 =============================== */

export interface IdempotencyRecord {
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftCostAllocationResponse;
  storedAt: string;
}

export interface CostAllocationRuleRepository {
  findByIdempotencyKey(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
}

/** 默认内存实现：同一 idempotencyKey 采用首写胜出。 */
export class InMemoryCostAllocationRuleRepository implements CostAllocationRuleRepository {
  private readonly records = new Map<string, IdempotencyRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    return this.records.get(idempotencyKey);
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    if (this.records.has(record.idempotencyKey)) {
      return;
    }
    this.records.set(record.idempotencyKey, record);
  }

  get size(): number {
    return this.records.size;
  }
}

/* =============================== service 层 =============================== */

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  // 2025-03-31T10:20:30.456Z -> 2025-03-31T10:20:30.456000Z（契约要求 6 位微秒）
  return `${iso.slice(0, 19)}${iso.slice(19, 23)}000Z`;
}

function nextCasVersion(expectedVersion: string): string {
  const current = BigInt(expectedVersion);
  const next = current + 1n;
  if (next > MAX_BIGINT) {
    throw new RuleCommandError('VERSION_OVERFLOW', '规则版本已达 BIGINT 上限，无法继续提交草稿', 409, {
      expectedVersion,
    });
  }
  return next.toString();
}

export interface CostAllocationCreateDraftDeps {
  repository: CostAllocationRuleRepository;
  now: () => Date;
  newId: () => string;
}

async function executeCreateDraft(
  deps: CostAllocationCreateDraftDeps,
  command: CreateDraftCostAllocationCommand,
): Promise<CreateDraftCostAllocationResponse> {
  const fingerprint = fingerprintOf(command);

  const existing = await deps.repository.findByIdempotencyKey(command.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new RuleCommandError(
        'IDEMPOTENCY_CONFLICT',
        '相同 idempotencyKey 已承载不同的成本归集草稿请求',
        409,
        { idempotencyKey: command.idempotencyKey },
      );
    }
    return {
      status: 'completed',
      receipt: { ...existing.response.receipt, replayed: true },
      result: { ...existing.response.result },
    };
  }

  const committedVersion = nextCasVersion(command.payload.definition.expectedVersion);
  const ruleRevisionId = deps.newId();
  const controlRevisionId = deps.newId();
  const receiptId = deps.newId();
  const completedAt = formatCompletedAt(deps.now());

  const response: CreateDraftCostAllocationResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: command.idempotencyKey,
      completedAt,
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: ruleRevisionId,
          revisionRef: { kind: 'cas', committedVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: controlRevisionId,
          revisionRef: { kind: 'cas', committedVersion },
        },
      ],
    },
    result: {
      ruleRevisionId,
      ruleVersion: committedVersion,
    },
  };

  await deps.repository.saveIdempotencyRecord({
    idempotencyKey: command.idempotencyKey,
    fingerprint,
    response,
    storedAt: completedAt,
  });

  return response;
}

/* =============================== handler 层 =============================== */

export type CreateDraftCostAllocationHandler = (
  input: unknown,
) => Promise<CreateDraftCostAllocationResponse>;

export function createCostAllocationCreateDraftHandler(
  overrides: Partial<CostAllocationCreateDraftDeps> = {},
): CreateDraftCostAllocationHandler {
  const deps: CostAllocationCreateDraftDeps = {
    repository: overrides.repository ?? new InMemoryCostAllocationRuleRepository(),
    now: overrides.now ?? ((): Date => new Date()),
    newId: overrides.newId ?? ((): string => randomUUID()),
  };

  return async function handleCreateDraftCostAllocation(
    input: unknown,
  ): Promise<CreateDraftCostAllocationResponse> {
    const command = parseCreateDraftCommand(input);
    return executeCreateDraft(deps, command);
  };
}

/** 默认单例（内存 repo），供不关心注入的调用方使用。 */
export const handleCostAllocationCreateDraft: CreateDraftCostAllocationHandler =
  createCostAllocationCreateDraftHandler();
