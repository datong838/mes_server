import { createHash, randomUUID } from 'node:crypto';

/* ============================ 契约常量（只读自冻结 schema） ============================ */

export const COMMAND_CODE = 'rule.qualityObligation.createDraft' as const;
export const SCHEMA_VERSION = 'u21-quality-policy.3' as const;
export const RULE_KIND = 'quality_obligation' as const;
export const ALGORITHM = 'mes.quality.obligation-union.1' as const;
export const MERGE_MODE = 'union_all_applicable_bindings' as const;
export const CONFLICT_MODE = 'deny' as const;
export const MISSING_EVIDENCE_MODE = 'incomplete' as const;

/** 由上游 schema registry 分配的规则 schema revision（response.result.schemaRevisionId）。 */
export const DEFAULT_SCHEMA_REVISION_ID = '6f1c2f8a-6d1a-4a1e-9d3b-1f2c3d4e5f60';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_MICRO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/**
 * 正 BIGINT 十进制字符串（与冻结契约 expectedVersion / committedVersion / version 的 pattern 一致），
 * 业务 CAS 一律用字符串，绝不走 JS number。
 */
const BIGINT_STRING_RE = new RegExp(
  '^(?:[1-9][0-9]{0,17}|9223372036854775807|[1-8][0-9]{18}|9[0-1][0-9]{17}|92[0-1][0-9]{16}|922[0-2][0-9]{15}|9223[0-2][0-9]{14}|92233[0-6][0-9]{13}|922337[0-1][0-9]{12}|92233720[0-2][0-9]{10}|922337203[0-5][0-9]{9}|9223372036[0-7][0-9]{8}|92233720368[0-4][0-9]{7}|922337203685[0-3][0-9]{6}|9223372036854[0-6][0-9]{5}|92233720368547[0-6][0-9]{4}|922337203685477[0-4][0-9]{3}|9223372036854775[0-7][0-9]{2}|922337203685477580[0-6])$',
);

/* ============================ 错误码 ============================ */

export type RuleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'DEFINITION_NOT_FOUND'
  | 'VERSION_CONFLICT';

export class RuleCommandError extends Error {
  readonly code: RuleErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: RuleErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    this.details = details;
  }
}

/* ============================ 请求 / 响应类型 ============================ */

export type AuthorityKind = 'regulatory' | 'customer' | 'product' | 'company' | 'operation';
export type Waivability = 'nonwaivable' | 'requires_explicit_exemption';

export type RequiredInspectionScope =
  | { kind: 'all_applicable_quality_set_members' }
  | { kind: 'explicit_operation_types'; operationTypeIds: string[] };

export interface QualityObligationRequirementEntry {
  dutyKey: string;
  authorityKind: AuthorityKind;
  sourceDocumentRevisionIds: string[];
  requiredInspectionScope: RequiredInspectionScope;
  waivability: Waivability;
  /** 契约在该字段处为数组型枚举，未在卡内展开的部分按“字符串数组”宽松校验。 */
  purposes?: string[];
}

export interface QualityObligationParameters {
  algorithm: typeof ALGORITHM;
  mergeMode: typeof MERGE_MODE;
  conflictMode: typeof CONFLICT_MODE;
  missingEvidenceMode: typeof MISSING_EVIDENCE_MODE;
  entries: QualityObligationRequirementEntry[];
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    definition: { id: string; expectedVersion: string };
    profileRevisionId: string;
    engineManifestRevisionId: string;
    ruleKind: typeof RULE_KIND;
    parameters: QualityObligationParameters;
  };
}

export interface AffectedObject {
  objectType: 'domain_draft';
  objectId: string;
  committedVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof COMMAND_CODE;
    completedAt: string;
    idempotencyKey: string;
    replayed: boolean;
    resultKind: 'quality_policy_draft';
    affectedObjects: [AffectedObject];
  };
  result: {
    draftId: string;
    draftRevisionId: string;
    version: string;
    definitionId: string;
    contentDigest: string;
    schemaRevisionId: string;
    ruleKind: typeof RULE_KIND;
    profileAdoptionId: string;
  };
}

/* ============================ 仓储（repo 层） ============================ */

export interface DefinitionRecord {
  id: string;
  /** 当前已提交版本（正 BIGINT 十进制字符串）。 */
  version: string;
}

export interface QualityObligationDraftRecord {
  draftId: string;
  draftRevisionId: string;
  version: string;
  definitionId: string;
  contentDigest: string;
  schemaRevisionId: string;
  profileAdoptionId: string;
  ruleKind: typeof RULE_KIND;
  businessDate: string;
  reason: string;
  profileRevisionId: string;
  engineManifestRevisionId: string;
  parameters: QualityObligationParameters;
  createdAt: string;
}

export interface IdempotencyRecord {
  requestDigest: string;
  response: CreateDraftResponse;
}

export interface QualityObligationRepo {
  getDefinition(definitionId: string): Promise<DefinitionRecord | undefined>;
  commitVersion(definitionId: string, expectedVersion: string, nextVersion: string): Promise<boolean>;
  saveDraft(draft: QualityObligationDraftRecord): Promise<void>;
  findIdempotent(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotent(idempotencyKey: string, record: IdempotencyRecord): Promise<void>;
}

export interface InMemoryQualityObligationRepo extends QualityObligationRepo {
  seedDefinition(record: DefinitionRecord): void;
  getDraft(draftId: string): QualityObligationDraftRecord | undefined;
  drafts(): QualityObligationDraftRecord[];
}

export function createInMemoryQualityObligationRepo(): InMemoryQualityObligationRepo {
  const definitions = new Map<string, DefinitionRecord>();
  const drafts = new Map<string, QualityObligationDraftRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();

  return {
    async getDefinition(definitionId: string): Promise<DefinitionRecord | undefined> {
      return definitions.get(definitionId);
    },
    async commitVersion(definitionId: string, expectedVersion: string, nextVersion: string): Promise<boolean> {
      const current = definitions.get(definitionId);
      if (current === undefined || current.version !== expectedVersion) {
        return false;
      }
      definitions.set(definitionId, { id: current.id, version: nextVersion });
      return true;
    },
    async saveDraft(draft: QualityObligationDraftRecord): Promise<void> {
      drafts.set(draft.draftId, draft);
    },
    async findIdempotent(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
      return idempotency.get(idempotencyKey);
    },
    async saveIdempotent(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
      idempotency.set(idempotencyKey, record);
    },
    seedDefinition(record: DefinitionRecord): void {
      definitions.set(record.id, { id: record.id, version: record.version });
    },
    getDraft(draftId: string): QualityObligationDraftRecord | undefined {
      return drafts.get(draftId);
    },
    drafts(): QualityObligationDraftRecord[] {
      return [...drafts.values()];
    },
  };
}

/* ============================ 入参校验（handler 层） ============================ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 必须为对象`, { field });
  }
  return value;
}

function requireString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 必须为字符串`, { field });
  }
  if (value.length < min || value.length > max) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 长度必须在 ${min}-${max} 之间`, {
      field,
      length: value.length,
    });
  }
  return value;
}

function requireConst<T extends string>(value: unknown, field: string, expected: T): T {
  if (value !== expected) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 必须为 ${expected}`, { field, expected });
  }
  return expected;
}

function requireEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 取值非法`, { field, allowed: [...allowed] });
  }
  return value as T;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 必须为 uuid`, { field });
  }
  return value;
}

function requireBigIntString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !BIGINT_STRING_RE.test(value)) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 必须为正 BIGINT 的十进制字符串`, { field });
  }
  return value;
}

function requireDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 必须为 YYYY-MM-DD`, { field });
  }
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 不是合法日期`, { field });
  }
  return value;
}

function requireArray(value: unknown, field: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 必须为数组`, { field });
  }
  if (value.length < min || value.length > max) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 元素数量必须在 ${min}-${max} 之间`, {
      field,
      length: value.length,
    });
  }
  return value;
}

function requireUuidArray(value: unknown, field: string, min: number, max: number): string[] {
  const items = requireArray(value, field, min, max);
  const result = items.map((item, index) => requireUuid(item, `${field}[${index}]`));
  if (new Set(result).size !== result.length) {
    throw new RuleCommandError('INVALID_ARGUMENT', `${field} 不允许重复项`, { field });
  }
  return result;
}

const AUTHORITY_KINDS: readonly AuthorityKind[] = ['regulatory', 'customer', 'product', 'company', 'operation'];
const WAIVABILITIES: readonly Waivability[] = ['nonwaivable', 'requires_explicit_exemption'];

export function parseRequiredInspectionScope(raw: unknown, field: string): RequiredInspectionScope {
  const scope = requireRecord(raw, field);
  const kind = scope.kind;
  if (kind === 'all_applicable_quality_set_members') {
    return { kind: 'all_applicable_quality_set_members' };
  }
  if (kind === 'explicit_operation_types') {
    const operationTypeIds = requireUuidArray(scope.operationTypeIds, `${field}.operationTypeIds`, 1, 1000);
    return { kind: 'explicit_operation_types', operationTypeIds };
  }
  throw new RuleCommandError('INVALID_ARGUMENT', `${field}.kind 取值非法`, { field: `${field}.kind` });
}

export function parseRequirementEntry(raw: unknown, index: number): QualityObligationRequirementEntry {
  const field = `payload.parameters.entries[${index}]`;
  const entry = requireRecord(raw, field);

  const dutyKey = requireString(entry.dutyKey, `${field}.dutyKey`, 1, 128);
  const authorityKind = requireEnum(entry.authorityKind, `${field}.authorityKind`, AUTHORITY_KINDS);
  const sourceDocumentRevisionIds = requireUuidArray(
    entry.sourceDocumentRevisionIds,
    `${field}.sourceDocumentRevisionIds`,
    1,
    1000,
  );
  const requiredInspectionScope = parseRequiredInspectionScope(
    entry.requiredInspectionScope,
    `${field}.requiredInspectionScope`,
  );
  const waivability = requireEnum(entry.waivability, `${field}.waivability`, WAIVABILITIES);

  const parsed: QualityObligationRequirementEntry = {
    dutyKey,
    authorityKind,
    sourceDocumentRevisionIds,
    requiredInspectionScope,
    waivability,
  };

  if (entry.purposes !== undefined) {
    const purposesRaw = requireArray(entry.purposes, `${field}.purposes`, 1, 100);
    const purposes = purposesRaw.map((item, purposeIndex) =>
      requireString(item, `${field}.purposes[${purposeIndex}]`, 1, 128),
    );
    if (new Set(purposes).size !== purposes.length) {
      throw new RuleCommandError('INVALID_ARGUMENT', `${field}.purposes 不允许重复项`, {
        field: `${field}.purposes`,
      });
    }
    parsed.purposes = purposes;
  }

  return parsed;
}

export function parseParameters(raw: unknown): QualityObligationParameters {
  const field = 'payload.parameters';
  const parameters = requireRecord(raw, field);

  const algorithm = requireConst(parameters.algorithm, `${field}.algorithm`, ALGORITHM);
  const mergeMode = requireConst(parameters.mergeMode, `${field}.mergeMode`, MERGE_MODE);
  const conflictMode = requireConst(parameters.conflictMode, `${field}.conflictMode`, CONFLICT_MODE);
  const missingEvidenceMode = requireConst(
    parameters.missingEvidenceMode,
    `${field}.missingEvidenceMode`,
    MISSING_EVIDENCE_MODE,
  );

  const entriesRaw = requireArray(parameters.entries, `${field}.entries`, 1, 1000);
  const entries = entriesRaw.map((entry, index) => parseRequirementEntry(entry, index));

  const seenDutyKeys = new Set<string>();
  for (const entry of entries) {
    if (seenDutyKeys.has(entry.dutyKey)) {
      throw new RuleCommandError('INVALID_ARGUMENT', `${field}.entries 中 dutyKey 重复`, {
        field: `${field}.entries`,
        dutyKey: entry.dutyKey,
      });
    }
    seenDutyKeys.add(entry.dutyKey);
  }

  return { algorithm, mergeMode, conflictMode, missingEvidenceMode, entries };
}

export function parseCreateDraftRequest(rawInput: unknown): CreateDraftRequest {
  const body = requireRecord(rawInput, 'body');

  if (body.schemaVersion !== SCHEMA_VERSION) {
    throw new RuleCommandError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `不支持的 schemaVersion: ${String(body.schemaVersion)}`,
      { field: 'schemaVersion', expected: SCHEMA_VERSION },
    );
  }

  const idempotencyKey = requireString(body.idempotencyKey, 'idempotencyKey', 1, 128);
  const businessDate = requireDate(body.businessDate, 'businessDate');
  const reason = requireString(body.reason, 'reason', 1, 2000);

  const payload = requireRecord(body.payload, 'payload');
  const definitionRaw = requireRecord(payload.definition, 'payload.definition');
  const definition = {
    id: requireUuid(definitionRaw.id, 'payload.definition.id'),
    expectedVersion: requireBigIntString(definitionRaw.expectedVersion, 'payload.definition.expectedVersion'),
  };
  const profileRevisionId = requireUuid(payload.profileRevisionId, 'payload.profileRevisionId');
  const engineManifestRevisionId = requireUuid(payload.engineManifestRevisionId, 'payload.engineManifestRevisionId');
  const ruleKind = requireConst(payload.ruleKind, 'payload.ruleKind', RULE_KIND);
  const parameters = parseParameters(payload.parameters);

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: { definition, profileRevisionId, engineManifestRevisionId, ruleKind, parameters },
  };
}

/* ============================ 工具 ============================ */

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 契约要求 completedAt 为微秒精度的 UTC 时间戳（6 位小数）。 */
export function formatDateTimeMicro(date: Date): string {
  const iso = date.toISOString();
  const formatted = `${iso.slice(0, -1)}000Z`;
  if (!DATETIME_MICRO_RE.test(formatted)) {
    throw new RuleCommandError('INVALID_ARGUMENT', 'completedAt 格式化失败', { value: formatted });
  }
  return formatted;
}

/* ============================ service + handler 编排 ============================ */

export type CreateDraftHandler = (rawInput: unknown) => Promise<CreateDraftResponse>;

export interface QualityObligationCreateDraftDeps {
  repo: QualityObligationRepo;
  now?: () => Date;
  newId?: () => string;
  schemaRevisionId?: string;
}

export function createQualityObligationCreateDraftHandler(
  deps: QualityObligationCreateDraftDeps,
): CreateDraftHandler {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const schemaRevisionId = deps.schemaRevisionId ?? DEFAULT_SCHEMA_REVISION_ID;

  return async function handler(rawInput: unknown): Promise<CreateDraftResponse> {
    // 1. 入参校验
    const request = parseCreateDraftRequest(rawInput);
    const requestDigest = sha256Hex(JSON.stringify(request));

    // 2. 幂等：同一 idempotencyKey 重放（内容一致）或冲突（内容不一致）
    const existing = await repo.findIdempotent(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestDigest !== requestDigest) {
        throw new RuleCommandError('IDEMPOTENCY_KEY_REUSED', '同一 idempotencyKey 对应了不同的请求内容', {
          idempotencyKey: request.idempotencyKey,
        });
      }
      return {
        ...existing.response,
        receipt: { ...existing.response.receipt, replayed: true },
      };
    }

    const { definition, profileRevisionId, engineManifestRevisionId, parameters } = request.payload;

    // 3. 定义存在性 + CAS 版本校验（正 BIGINT 十进制字符串）
    const current = await repo.getDefinition(definition.id);
    if (current === undefined) {
      throw new RuleCommandError('DEFINITION_NOT_FOUND', '质量义务定义不存在', {
        definitionId: definition.id,
      });
    }
    if (current.version !== definition.expectedVersion) {
      throw new RuleCommandError('VERSION_CONFLICT', '定义版本已变更，请刷新后重试', {
        definitionId: definition.id,
        expectedVersion: definition.expectedVersion,
        actualVersion: current.version,
      });
    }

    const nextVersion = (BigInt(definition.expectedVersion) + BigInt(1)).toString();
    const committed = await repo.commitVersion(definition.id, definition.expectedVersion, nextVersion);
    if (!committed) {
      throw new RuleCommandError('VERSION_CONFLICT', '定义版本 CAS 失败', {
        definitionId: definition.id,
        expectedVersion: definition.expectedVersion,
      });
    }

    // 4. 落草稿
    const draft: QualityObligationDraftRecord = {
      draftId: newId(),
      draftRevisionId: newId(),
      version: nextVersion,
      definitionId: definition.id,
      contentDigest: sha256Hex(
        JSON.stringify({
          ruleKind: RULE_KIND,
          definitionId: definition.id,
          profileRevisionId,
          engineManifestRevisionId,
          businessDate: request.businessDate,
          parameters,
        }),
      ),
      schemaRevisionId,
      profileAdoptionId: newId(),
      ruleKind: RULE_KIND,
      businessDate: request.businessDate,
      reason: request.reason,
      profileRevisionId,
      engineManifestRevisionId,
      parameters,
      createdAt: formatDateTimeMicro(now()),
    };
    await repo.saveDraft(draft);

    // 5. 组装契约响应
    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        completedAt: formatDateTimeMicro(now()),
        idempotencyKey: request.idempotencyKey,
        replayed: false,
        resultKind: 'quality_policy_draft',
        affectedObjects: [
          {
            objectType: 'domain_draft',
            objectId: draft.draftId,
            committedVersion: draft.version,
          },
        ],
      },
      result: {
        draftId: draft.draftId,
        draftRevisionId: draft.draftRevisionId,
        version: draft.version,
        definitionId: draft.definitionId,
        contentDigest: draft.contentDigest,
        schemaRevisionId: draft.schemaRevisionId,
        ruleKind: RULE_KIND,
        profileAdoptionId: draft.profileAdoptionId,
      },
    };

    await repo.saveIdempotent(request.idempotencyKey, { requestDigest, response });
    return response;
  };
}

/** 默认单例（服务端注册用；进程内内存仓储，生产可替换 deps.repo）。 */
export const ruleQualityObligationCreateDraftHandler: CreateDraftHandler =
  createQualityObligationCreateDraftHandler({ repo: createInMemoryQualityObligationRepo() });
