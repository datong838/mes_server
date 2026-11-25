import { randomUUID } from 'node:crypto';

/* ================================================================== */
/* 1. 契约常量与类型（对齐 cloud/contracts/schemas/                    */
/*    rule.countVariance.createDraft.request/response.schema.json）    */
/* ================================================================== */

export const COMMAND_CODE = 'rule.countVariance.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const PARAMETER_FAMILY = 'countVariance' as const;

export const CUTOFF_METHODS = ['freeze', 'watermark_reconciliation'] as const;
export const VALUATION_METHODS = ['approved_period_cost', 'specific_source_cost'] as const;
export const LATE_EVENT_HANDLINGS = ['review_required', 'recompute_open_period'] as const;

export type CutoffMethod = (typeof CUTOFF_METHODS)[number];
export type ValuationMethod = (typeof VALUATION_METHODS)[number];
export type LateEventHandling = (typeof LATE_EVENT_HANDLINGS)[number];

export interface QuantityValue {
  /** 十进制字符串，领域守卫要求严格大于 0 */
  value: string;
  uomId: string;
}

export interface CountVarianceParameters {
  tolerance: QuantityValue;
  movementWindowMinutes: number;
  cutoffMethod: CutoffMethod;
  valuationMethod: ValuationMethod;
  lateEventHandling: LateEventHandling;
}

export interface RuleScope {
  legalEntityIds: string[];
  siteIds: string[];
  itemIds: string[];
}

export interface RuleDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface CreateDraftPayload {
  parameterFamily: typeof PARAMETER_FAMILY;
  definition: RuleDefinitionRef;
  parameters: CountVarianceParameters;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  scope?: RuleScope;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate?: string;
  reason?: string;
  payload: CreateDraftPayload;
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
  resultKind: 'native_rule_authored';
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

/* ================================================================== */
/* 2. 错误码与命令结果                                                 */
/* ================================================================== */

export type ErrorCode =
  | 'RULE_COUNT_VARIANCE_INVALID_REQUEST'
  | 'RULE_COUNT_VARIANCE_IDEMPOTENCY_KEY_REUSED'
  | 'RULE_COUNT_VARIANCE_DEFINITION_NOT_FOUND'
  | 'RULE_COUNT_VARIANCE_VERSION_CONFLICT';

export interface CommandErrorPayload {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type CommandOutcome =
  | { ok: true; value: CreateDraftResponse }
  | { ok: false; error: CommandErrorPayload };

export class RuleCommandError extends Error {
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/* ================================================================== */
/* 3. 数据访问层（repo 抽象 + 内存实现，供 handler 编排使用）            */
/* ================================================================== */

export interface RuleDefinitionRecord {
  id: string;
  parameterFamily: typeof PARAMETER_FAMILY;
  /** 正 BIGINT 十进制字符串，不使用 JS number */
  version: string;
}

export interface RevisionRecord {
  ruleRevisionId: string;
  definitionId: string;
  ruleVersion: string;
  businessDate: string | null;
  reason: string | null;
  parameters: CountVarianceParameters;
  scope: RuleScope | null;
}

export interface ControlRecord {
  controlId: string;
  definitionId: string;
  committedVersion: string;
}

export interface CommitInput {
  definitionId: string;
  expectedVersion: string;
  nextVersion: string;
  revision: RevisionRecord;
  control: ControlRecord;
}

export interface StoredReceipt {
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface CountVarianceRepo {
  findDefinition(id: string): Promise<RuleDefinitionRecord | undefined>;
  findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  commit(input: CommitInput): Promise<void>;
  saveReceipt(receipt: StoredReceipt): Promise<void>;
}

function cloneResponse(response: CreateDraftResponse): CreateDraftResponse {
  return JSON.parse(JSON.stringify(response)) as CreateDraftResponse;
}

export class InMemoryCountVarianceRepo implements CountVarianceRepo {
  private readonly definitions = new Map<string, RuleDefinitionRecord>();
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly revisions = new Map<string, RevisionRecord>();
  private readonly controls = new Map<string, ControlRecord>();

  public seedDefinition(record: RuleDefinitionRecord): void {
    this.definitions.set(record.id, { ...record });
  }

  public async findDefinition(id: string): Promise<RuleDefinitionRecord | undefined> {
    const found = this.definitions.get(id);
    return found === undefined ? undefined : { ...found };
  }

  public async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
    const found = this.receipts.get(idempotencyKey);
    if (found === undefined) {
      return undefined;
    }
    return {
      idempotencyKey: found.idempotencyKey,
      fingerprint: found.fingerprint,
      response: cloneResponse(found.response),
    };
  }

  public async commit(input: CommitInput): Promise<void> {
    const definition = this.definitions.get(input.definitionId);
    if (definition === undefined) {
      throw new RuleCommandError(
        'RULE_COUNT_VARIANCE_DEFINITION_NOT_FOUND',
        `规则定义 ${input.definitionId} 不存在`,
        { definitionId: input.definitionId },
      );
    }
    if (definition.version !== input.expectedVersion) {
      throw new RuleCommandError(
        'RULE_COUNT_VARIANCE_VERSION_CONFLICT',
        `期望版本 ${input.expectedVersion} 与当前版本 ${definition.version} 不一致`,
        {
          definitionId: input.definitionId,
          expectedVersion: input.expectedVersion,
          currentVersion: definition.version,
        },
      );
    }
    definition.version = input.nextVersion;
    this.revisions.set(input.revision.ruleRevisionId, { ...input.revision });
    this.controls.set(input.control.controlId, { ...input.control });
  }

  public async saveReceipt(receipt: StoredReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, {
      idempotencyKey: receipt.idempotencyKey,
      fingerprint: receipt.fingerprint,
      response: cloneResponse(receipt.response),
    });
  }

  public getDefinitionVersion(id: string): string | undefined {
    return this.definitions.get(id)?.version;
  }

  public countRevisions(): number {
    return this.revisions.size;
  }

  public getRevision(ruleRevisionId: string): RevisionRecord | undefined {
    const found = this.revisions.get(ruleRevisionId);
    return found === undefined ? undefined : { ...found };
  }

  public getControl(controlId: string): ControlRecord | undefined {
    const found = this.controls.get(controlId);
    return found === undefined ? undefined : { ...found };
  }
}

/* ================================================================== */
/* 4. 入参校验（schema 冻结，additionalProperties=false 全部落地）      */
/* ================================================================== */

type JsonObject = Record<string, unknown>;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const QUANTITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_QUANTITY_RE = /^0(?:\.0{1,6})?$/;
const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;
const INT4_MAX = 2147483647;

function invalid(path: string, message: string): RuleCommandError {
  return new RuleCommandError(
    'RULE_COUNT_VARIANCE_INVALID_REQUEST',
    `${path} ${message}`,
    { path, reason: message },
  );
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown, path: string): JsonObject {
  if (!isPlainObject(value)) {
    throw invalid(path, '必须是一个 object');
  }
  return value;
}

function assertAllowedKeys(obj: JsonObject, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path}.${key}`, '不是契约允许的字段');
    }
  }
}

function requireKey(obj: JsonObject, key: string, path: string): unknown {
  const value = obj[key];
  if (value === undefined) {
    throw invalid(`${path}.${key}`, '为必填字段');
  }
  return value;
}

function readStringField(
  obj: JsonObject,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
  required: boolean,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    if (required) {
      throw invalid(`${path}.${key}`, '为必填字段');
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw invalid(`${path}.${key}`, '必须是字符串');
  }
  if (value.length < minLength || value.length > maxLength) {
    throw invalid(`${path}.${key}`, `长度必须在 ${minLength} 与 ${maxLength} 之间`);
  }
  return value;
}

function readUuidField(
  obj: JsonObject,
  key: string,
  path: string,
  required: boolean,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    if (required) {
      throw invalid(`${path}.${key}`, '为必填字段');
    }
    return undefined;
  }
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw invalid(`${path}.${key}`, '必须是 uuid');
  }
  return value;
}

function readCasVersionField(obj: JsonObject, key: string, path: string): string {
  const value = obj[key];
  if (value === undefined) {
    throw invalid(`${path}.${key}`, '为必填字段');
  }
  if (typeof value !== 'string' || !POSITIVE_BIGINT_RE.test(value)) {
    throw invalid(`${path}.${key}`, '必须是正 BIGINT 的十进制字符串');
  }
  if (BigInt(value) > BIGINT_MAX) {
    throw invalid(`${path}.${key}`, '不得超过 9223372036854775807');
  }
  return value;
}

function readEnumField<T extends string>(
  obj: JsonObject,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const value = obj[key];
  if (value === undefined) {
    throw invalid(`${path}.${key}`, '为必填字段');
  }
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`${path}.${key}`, `必须是 ${allowed.join(' / ')} 之一`);
  }
  return value as T;
}

function readUuidArrayField(
  obj: JsonObject,
  key: string,
  path: string,
  minItems: number,
  maxItems: number,
  required: boolean,
): string[] | undefined {
  const value = obj[key];
  if (value === undefined) {
    if (required) {
      throw invalid(`${path}.${key}`, '为必填字段');
    }
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalid(`${path}.${key}`, '必须是数组');
  }
  if (value.length < minItems || value.length > maxItems) {
    throw invalid(`${path}.${key}`, `元素数量必须在 ${minItems} 与 ${maxItems} 之间`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    const itemPath = `${path}.${key}[${index}]`;
    if (typeof item !== 'string' || !UUID_RE.test(item)) {
      throw invalid(itemPath, '必须是 uuid');
    }
    if (seen.has(item)) {
      throw invalid(itemPath, '必须唯一');
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function assertCalendarDate(value: string, path: string): void {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    throw invalid(path, '必须是 YYYY-MM-DD 格式的日期');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const instant = new Date(Date.UTC(year, month - 1, day));
  if (
    instant.getUTCFullYear() !== year ||
    instant.getUTCMonth() !== month - 1 ||
    instant.getUTCDate() !== day
  ) {
    throw invalid(path, '必须是真实存在的日历日期');
  }
}

function parseTolerance(value: unknown, path: string): QuantityValue {
  const obj = asObject(value, path);
  assertAllowedKeys(obj, ['value', 'uomId'], path);
  const rawValue = readStringField(obj, 'value', path, 1, 21, true) as string;
  if (!QUANTITY_RE.test(rawValue)) {
    throw invalid(`${path}.value`, '必须是整数位不超过 14 位、小数位不超过 6 位的十进制数量');
  }
  if (ZERO_QUANTITY_RE.test(rawValue)) {
    throw invalid(`${path}.value`, '领域守卫要求严格大于 0');
  }
  const uomId = readUuidField(obj, 'uomId', path, true) as string;
  return { value: rawValue, uomId };
}

function parseParameters(value: unknown, path: string): CountVarianceParameters {
  const obj = asObject(value, path);
  assertAllowedKeys(
    obj,
    ['tolerance', 'movementWindowMinutes', 'cutoffMethod', 'valuationMethod', 'lateEventHandling'],
    path,
  );
  const tolerance = parseTolerance(requireKey(obj, 'tolerance', path), `${path}.tolerance`);

  const rawWindow = requireKey(obj, 'movementWindowMinutes', path);
  if (
    typeof rawWindow !== 'number' ||
    !Number.isInteger(rawWindow) ||
    rawWindow < 1 ||
    rawWindow > INT4_MAX
  ) {
    throw invalid(`${path}.movementWindowMinutes`, '必须是 >= 1 的整数');
  }

  const cutoffMethod = readEnumField(obj, 'cutoffMethod', path, CUTOFF_METHODS);
  const valuationMethod = readEnumField(obj, 'valuationMethod', path, VALUATION_METHODS);
  const lateEventHandling = readEnumField(obj, 'lateEventHandling', path, LATE_EVENT_HANDLINGS);

  return {
    tolerance,
    movementWindowMinutes: rawWindow,
    cutoffMethod,
    valuationMethod,
    lateEventHandling,
  };
}

function parseScope(value: unknown, path: string): RuleScope {
  const obj = asObject(value, path);
  assertAllowedKeys(obj, ['legalEntityIds', 'siteIds', 'itemIds'], path);
  const legalEntityIds = readUuidArrayField(obj, 'legalEntityIds', path, 1, 500, true) as string[];
  const siteIds = readUuidArrayField(obj, 'siteIds', path, 0, 500, false) ?? [];
  const itemIds = readUuidArrayField(obj, 'itemIds', path, 0, 500, false) ?? [];
  return { legalEntityIds, siteIds, itemIds };
}

function parseDefinition(value: unknown, path: string): RuleDefinitionRef {
  const obj = asObject(value, path);
  assertAllowedKeys(obj, ['id', 'expectedVersion'], path);
  const id = readUuidField(obj, 'id', path, true) as string;
  const expectedVersion = readCasVersionField(obj, 'expectedVersion', path);
  return { id, expectedVersion };
}

function parsePayload(value: unknown, path: string): CreateDraftPayload {
  const obj = asObject(value, path);
  assertAllowedKeys(
    obj,
    ['parameterFamily', 'definition', 'parameters', 'profileAdoptionId', 'engineManifestRevisionId', 'scope'],
    path,
  );
  const family = requireKey(obj, 'parameterFamily', path);
  if (family !== PARAMETER_FAMILY) {
    throw invalid(`${path}.parameterFamily`, `必须等于 "${PARAMETER_FAMILY}"`);
  }
  const definition = parseDefinition(requireKey(obj, 'definition', path), `${path}.definition`);
  const parameters = parseParameters(requireKey(obj, 'parameters', path), `${path}.parameters`);
  const profileAdoptionId = readUuidField(obj, 'profileAdoptionId', path, false);
  const engineManifestRevisionId = readUuidField(obj, 'engineManifestRevisionId', path, false);
  const rawScope = obj['scope'];
  const scope = rawScope === undefined ? undefined : parseScope(rawScope, `${path}.scope`);

  return {
    parameterFamily: PARAMETER_FAMILY,
    definition,
    parameters,
    ...(profileAdoptionId !== undefined ? { profileAdoptionId } : {}),
    ...(engineManifestRevisionId !== undefined ? { engineManifestRevisionId } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

export function parseRequest(raw: unknown): CreateDraftRequest {
  const root = asObject(raw, '$');
  assertAllowedKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], '$');

  const schemaVersion = requireKey(root, 'schemaVersion', '$');
  if (schemaVersion !== SCHEMA_VERSION) {
    throw invalid('$.schemaVersion', `必须等于 "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = readStringField(root, 'idempotencyKey', '$', 1, 128, true) as string;

  const rawBusinessDate = readStringField(root, 'businessDate', '$', 10, 10, false);
  let businessDate: string | undefined;
  if (rawBusinessDate !== undefined) {
    assertCalendarDate(rawBusinessDate, '$.businessDate');
    businessDate = rawBusinessDate;
  }

  const reason = readStringField(root, 'reason', '$', 1, 2000, false);

  const payload = parsePayload(requireKey(root, 'payload', '$'), '$.payload');

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    payload,
    ...(businessDate !== undefined ? { businessDate } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/* ================================================================== */
/* 5. 工具函数                                                         */
/* ================================================================== */

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}

function formatDateTime(date: Date): string {
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

function toErrorOutcome(error: unknown): CommandOutcome {
  if (error instanceof RuleCommandError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  throw error;
}

/* ================================================================== */
/* 6. handler（编排）：校验 → 幂等 → 业务（CAS）→ 落库 → 回执           */
/* ================================================================== */

export interface HandlerDeps {
  repo: CountVarianceRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function createCountVarianceDraft(
  raw: unknown,
  deps: HandlerDeps,
): Promise<CommandOutcome> {
  let request: CreateDraftRequest;
  try {
    request = parseRequest(raw);
  } catch (error) {
    return toErrorOutcome(error);
  }

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const fingerprint = canonicalize(request);

  try {
    const replay = await deps.repo.findReceipt(request.idempotencyKey);
    if (replay !== undefined) {
      if (replay.fingerprint !== fingerprint) {
        throw new RuleCommandError(
          'RULE_COUNT_VARIANCE_IDEMPOTENCY_KEY_REUSED',
          `幂等键 ${request.idempotencyKey} 已用于不同的请求体`,
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return {
        ok: true,
        value: {
          status: 'completed',
          receipt: { ...replay.response.receipt, replayed: true },
          result: { ...replay.response.result },
        },
      };
    }

    const definitionId = request.payload.definition.id;
    const definition = await deps.repo.findDefinition(definitionId);
    if (definition === undefined) {
      throw new RuleCommandError(
        'RULE_COUNT_VARIANCE_DEFINITION_NOT_FOUND',
        `规则定义 ${definitionId} 不存在`,
        { definitionId },
      );
    }
    if (definition.parameterFamily !== PARAMETER_FAMILY) {
      throw invalid(
        '$.payload.definition.id',
        `规则定义 ${definitionId} 不属于参数族 ${PARAMETER_FAMILY}`,
      );
    }
    if (definition.version !== request.payload.definition.expectedVersion) {
      throw new RuleCommandError(
        'RULE_COUNT_VARIANCE_VERSION_CONFLICT',
        `期望版本 ${request.payload.definition.expectedVersion} 与当前版本 ${definition.version} 不一致`,
        {
          definitionId,
          expectedVersion: request.payload.definition.expectedVersion,
          currentVersion: definition.version,
        },
      );
    }

    const nextVersion = (BigInt(definition.version) + 1n).toString();
    const ruleRevisionId = newId();
    const controlId = newId();
    const receiptId = newId();
    const completedAt = formatDateTime(now());

    const revision: RevisionRecord = {
      ruleRevisionId,
      definitionId,
      ruleVersion: nextVersion,
      businessDate: request.businessDate ?? null,
      reason: request.reason ?? null,
      parameters: request.payload.parameters,
      scope: request.payload.scope ?? null,
    };
    const control: ControlRecord = { controlId, definitionId, committedVersion: nextVersion };

    await deps.repo.commit({
      definitionId,
      expectedVersion: definition.version,
      nextVersion,
      revision,
      control,
    });

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        completedAt,
        resultKind: 'native_rule_authored',
        replayed: false,
        affectedObjects: [
          {
            objectType: 'business_rule_revision',
            objectId: ruleRevisionId,
            revisionRef: { kind: 'cas', committedVersion: nextVersion },
          },
          {
            objectType: 'rule_revision_control',
            objectId: controlId,
            revisionRef: { kind: 'cas', committedVersion: nextVersion },
          },
        ],
      },
      result: { ruleRevisionId, ruleVersion: nextVersion },
    };

    await deps.repo.saveReceipt({
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      response,
    });

    return { ok: true, value: response };
  } catch (error) {
    return toErrorOutcome(error);
  }
}
