/**
 * rule.demand.createDraft —— 为 demand 参数族起草原生规则版本（模块 M-rule / 域 rule）。
 *
 * 分层：handler（入参校验 + 编排，失败抛错误码）、service（幂等判定 / CAS 版本推进 / 回执组装）、
 * repo（RuleDemandRepository 接口与 InMemoryRuleDemandRepository 实现）。
 * 契约：cloud/contracts/schemas/rule.demand.createDraft.request.schema.json 与 .response.schema.json（只读）。
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.demand.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const RESULT_KIND = 'native_rule_authored' as const;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const QUANTITY_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;
const BIGINT_MAX = 9223372036854775807n;

/* --------------------------------------------------------------- 错误码 */

export type RuleDemandErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT';

export class RuleDemandCommandError extends Error {
  readonly code: RuleDemandErrorCode;
  readonly field: string | undefined;

  constructor(code: RuleDemandErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'RuleDemandCommandError';
    this.code = code;
    this.field = field;
  }
}

function fail(code: RuleDemandErrorCode, message: string, field?: string): never {
  throw new RuleDemandCommandError(code, message, field);
}

function invalid(message: string, field?: string): never {
  return fail('INVALID_ARGUMENT', message, field);
}

/* --------------------------------------------------------------- 入参类型 */

export type RuleDemandAuthorizationMode = 'firm_only' | 'approved_stock' | 'forecast_with_limit';
export type RuleDemandConversionOrder = 'due_date' | 'explicit_source';

export interface RuleQuantity {
  value: string;
  uomId: string;
}

export interface DemandParameters {
  authorizationMode: RuleDemandAuthorizationMode;
  maximumAuthorizedQuantity: RuleQuantity;
  validityDays: number;
  allowPartialConversion: boolean;
  conversionOrder: RuleDemandConversionOrder;
}

export interface DemandScope {
  legalEntityIds: string[];
  siteIds: string[];
  itemIds: string[];
}

export interface RuleDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface DemandDraftPayload {
  parameterFamily: 'demand';
  definition: RuleDefinitionRef;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters: DemandParameters;
  scope: DemandScope;
}

export interface CreateDemandDraftCommand {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: DemandDraftPayload;
}

/* --------------------------------------------------------------- 出参类型 */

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

export interface CreateDemandDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: {
    ruleRevisionId: string;
    ruleVersion: string;
  };
}

/* --------------------------------------------------------------- repo 层 */

export interface StoredDemandDraft {
  receiptId: string;
  idempotencyKey: string;
  fingerprint: string;
  businessDate: string;
  reason: string;
  definitionId: string;
  ruleRevisionId: string;
  ruleVersion: string;
  controlObjectId: string;
  controlVersion: string;
  completedAt: string;
}

export interface RuleDemandRepository {
  findByIdempotencyKey(idempotencyKey: string): StoredDemandDraft | undefined;
  insert(draft: StoredDemandDraft): void;
  currentVersion(counterKey: string): string | undefined;
  advanceVersion(counterKey: string, expectedVersion: string): string;
}

export class InMemoryRuleDemandRepository implements RuleDemandRepository {
  private readonly drafts = new Map<string, StoredDemandDraft>();
  private readonly versions = new Map<string, string>();

  findByIdempotencyKey(idempotencyKey: string): StoredDemandDraft | undefined {
    return this.drafts.get(idempotencyKey);
  }

  insert(draft: StoredDemandDraft): void {
    if (this.drafts.has(draft.idempotencyKey)) {
      fail('IDEMPOTENCY_CONFLICT', `idempotencyKey ${draft.idempotencyKey} 已存在`, 'idempotencyKey');
    }
    this.drafts.set(draft.idempotencyKey, { ...draft });
  }

  currentVersion(counterKey: string): string | undefined {
    return this.versions.get(counterKey);
  }

  advanceVersion(counterKey: string, expectedVersion: string): string {
    const current = this.versions.get(counterKey);
    const expected = BigInt(expectedVersion);
    const base = current === undefined ? expected : BigInt(current) > expected ? BigInt(current) : expected;
    const next = (base + 1n).toString();
    this.versions.set(counterKey, next);
    return next;
  }
}

/* --------------------------------------------------------------- 校验工具 */

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(`${path} 必须是 JSON 对象`, path);
  }
  return value as Record<string, unknown>;
}

function assertNoExtraKeys(source: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      invalid(`${path}.${key} 不是允许的字段`, `${path}.${key}`);
    }
  }
}

function readString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = source[key];
  if (typeof value !== 'string') {
    invalid(`${path} 必须是字符串`, path);
  }
  if (value.length < minLength || value.length > maxLength) {
    invalid(`${path} 长度必须在 ${minLength}..${maxLength} 之间`, path);
  }
  return value;
}

function readUuid(source: Record<string, unknown>, key: string, path: string): string {
  const value = readString(source, key, path, 1, 64);
  if (!UUID_PATTERN.test(value)) {
    invalid(`${path} 必须是 uuid`, path);
  }
  return value;
}

function readOptionalUuid(source: Record<string, unknown>, key: string, path: string): string | undefined {
  if (source[key] === undefined) {
    return undefined;
  }
  return readUuid(source, key, path);
}

function readBigintCas(source: Record<string, unknown>, key: string, path: string): string {
  const value = readString(source, key, path, 1, 19);
  if (!POSITIVE_INTEGER_PATTERN.test(value)) {
    invalid(`${path} 必须是正整数的十进制字符串`, path);
  }
  if (BigInt(value) > BIGINT_MAX) {
    invalid(`${path} 超出 BIGINT 上界`, path);
  }
  return value;
}

function readBusinessDate(source: Record<string, unknown>, key: string, path: string): string {
  const value = readString(source, key, path, 10, 10);
  if (!DATE_PATTERN.test(value)) {
    invalid(`${path} 必须符合 YYYY-MM-DD`, path);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    invalid(`${path} 不是合法的日历日期`, path);
  }
  return value;
}

function readBoolean(source: Record<string, unknown>, key: string, path: string): boolean {
  const value = source[key];
  if (typeof value !== 'boolean') {
    invalid(`${path} 必须是布尔值`, path);
  }
  return value;
}

function readPositiveInteger(source: Record<string, unknown>, key: string, path: string): number {
  const value = source[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    invalid(`${path} 必须是大于等于 1 的整数`, path);
  }
  return value;
}

function readUuidArray(
  source: Record<string, unknown>,
  key: string,
  path: string,
  minItems: number,
  maxItems: number,
): string[] {
  const raw = source[key];
  if (!Array.isArray(raw)) {
    invalid(`${path} 必须是数组`, path);
  }
  const list = raw as readonly unknown[];
  if (list.length < minItems || list.length > maxItems) {
    invalid(`${path} 元素个数必须在 ${minItems}..${maxItems} 之间`, path);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
      invalid(`${path}[${index}] 必须是 uuid`, `${path}[${index}]`);
    }
    if (seen.has(item)) {
      invalid(`${path} 不允许重复元素`, path);
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

/* --------------------------------------------------------------- 入参解析 */

function parseQuantity(raw: unknown, path: string): RuleQuantity {
  const quantity = requireObject(raw, path);
  assertNoExtraKeys(quantity, ['value', 'uomId'], path);
  const value = readString(quantity, 'value', `${path}.value`, 1, 21);
  if (!QUANTITY_PATTERN.test(value)) {
    invalid(`${path}.value 必须符合数量格式`, `${path}.value`);
  }
  if (Number(value) <= 0) {
    invalid(`${path}.value 必须严格大于 0`, `${path}.value`);
  }
  const uomId = readUuid(quantity, 'uomId', `${path}.uomId`);
  return { value, uomId };
}

function parseParameters(raw: unknown): DemandParameters {
  const path = 'payload.parameters';
  const parameters = requireObject(raw, path);
  assertNoExtraKeys(
    parameters,
    ['authorizationMode', 'maximumAuthorizedQuantity', 'validityDays', 'allowPartialConversion', 'conversionOrder'],
    path,
  );
  const authorizationMode = parameters['authorizationMode'];
  if (
    authorizationMode !== 'firm_only' &&
    authorizationMode !== 'approved_stock' &&
    authorizationMode !== 'forecast_with_limit'
  ) {
    invalid(`${path}.authorizationMode 取值非法`, `${path}.authorizationMode`);
  }
  const conversionOrder = parameters['conversionOrder'];
  if (conversionOrder !== 'due_date' && conversionOrder !== 'explicit_source') {
    invalid(`${path}.conversionOrder 取值非法`, `${path}.conversionOrder`);
  }
  return {
    authorizationMode,
    maximumAuthorizedQuantity: parseQuantity(
      parameters['maximumAuthorizedQuantity'],
      `${path}.maximumAuthorizedQuantity`,
    ),
    validityDays: readPositiveInteger(parameters, 'validityDays', `${path}.validityDays`),
    allowPartialConversion: readBoolean(parameters, 'allowPartialConversion', `${path}.allowPartialConversion`),
    conversionOrder,
  };
}

function parseScope(raw: unknown): DemandScope {
  const path = 'payload.scope';
  const scope = requireObject(raw, path);
  assertNoExtraKeys(scope, ['legalEntityIds', 'siteIds', 'itemIds'], path);
  const legalEntityIds = readUuidArray(scope, 'legalEntityIds', `${path}.legalEntityIds`, 1, 500);
  const siteIds =
    scope['siteIds'] === undefined ? [] : readUuidArray(scope, 'siteIds', `${path}.siteIds`, 0, 500);
  const itemIds =
    scope['itemIds'] === undefined ? [] : readUuidArray(scope, 'itemIds', `${path}.itemIds`, 0, 500);
  return { legalEntityIds, siteIds, itemIds };
}

function parseDefinition(raw: unknown): RuleDefinitionRef {
  const path = 'payload.definition';
  const definition = requireObject(raw, path);
  assertNoExtraKeys(definition, ['id', 'expectedVersion'], path);
  return {
    id: readUuid(definition, 'id', `${path}.id`),
    expectedVersion: readBigintCas(definition, 'expectedVersion', `${path}.expectedVersion`),
  };
}

function parsePayload(raw: unknown): DemandDraftPayload {
  const path = 'payload';
  const payload = requireObject(raw, path);
  assertNoExtraKeys(
    payload,
    ['parameterFamily', 'definition', 'profileAdoptionId', 'engineManifestRevisionId', 'parameters', 'scope'],
    path,
  );
  if (payload['parameterFamily'] !== 'demand') {
    invalid(`${path}.parameterFamily 必须为 demand`, `${path}.parameterFamily`);
  }
  const profileAdoptionId = readOptionalUuid(payload, 'profileAdoptionId', `${path}.profileAdoptionId`);
  const engineManifestRevisionId = readOptionalUuid(
    payload,
    'engineManifestRevisionId',
    `${path}.engineManifestRevisionId`,
  );
  const draft: DemandDraftPayload = {
    parameterFamily: 'demand',
    definition: parseDefinition(payload['definition']),
    parameters: parseParameters(payload['parameters']),
    scope: parseScope(payload['scope']),
  };
  if (profileAdoptionId !== undefined) {
    draft.profileAdoptionId = profileAdoptionId;
  }
  if (engineManifestRevisionId !== undefined) {
    draft.engineManifestRevisionId = engineManifestRevisionId;
  }
  return draft;
}

export function parseCreateDemandDraftCommand(raw: unknown): CreateDemandDraftCommand {
  const path = 'command';
  const command = requireObject(raw, path);
  assertNoExtraKeys(command, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], path);
  if (command['schemaVersion'] !== SCHEMA_VERSION) {
    fail('UNSUPPORTED_SCHEMA_VERSION', `schemaVersion 必须为 ${SCHEMA_VERSION}`, 'schemaVersion');
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: readString(command, 'idempotencyKey', 'idempotencyKey', 1, 128),
    businessDate: readBusinessDate(command, 'businessDate', 'businessDate'),
    reason: readString(command, 'reason', 'reason', 1, 2000),
    payload: parsePayload(command['payload']),
  };
}

/* --------------------------------------------------------------- 辅助函数 */

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function fingerprintOf(command: CreateDemandDraftCommand): string {
  return createHash('sha256').update(stableStringify(command)).digest('hex');
}

export function formatTimestamp(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    invalid('时钟返回了非法时间', 'completedAt');
  }
  const iso = date.toISOString();
  const millis = iso.slice(20, 23);
  return `${iso.slice(0, 19)}.${millis}000Z`;
}

function assertVersionMatches(
  repo: RuleDemandRepository,
  counterKey: string,
  expectedVersion: string,
  field: string,
): void {
  const current = repo.currentVersion(counterKey);
  if (current !== undefined && current !== expectedVersion) {
    fail('VERSION_CONFLICT', `${field} 已过期：当前版本为 ${current}`, field);
  }
}

function buildResponse(stored: StoredDemandDraft, replayed: boolean): CreateDemandDraftResponse {
  return {
    status: 'completed',
    receipt: {
      receiptId: stored.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: stored.idempotencyKey,
      completedAt: stored.completedAt,
      resultKind: RESULT_KIND,
      replayed,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: stored.ruleRevisionId,
          revisionRef: { kind: 'cas', committedVersion: stored.ruleVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: stored.controlObjectId,
          revisionRef: { kind: 'cas', committedVersion: stored.controlVersion },
        },
      ],
    },
    result: {
      ruleRevisionId: stored.ruleRevisionId,
      ruleVersion: stored.ruleVersion,
    },
  };
}

/* --------------------------------------------------------------- handler 层 */

export function handleCreateDemandDraft(
  raw: unknown,
  repo: RuleDemandRepository,
  now: () => Date = () => new Date(),
): CreateDemandDraftResponse {
  // 1) 入参校验（失败即抛 INVALID_ARGUMENT / UNSUPPORTED_SCHEMA_VERSION）
  const command = parseCreateDemandDraftCommand(raw);
  const fingerprint = fingerprintOf(command);

  // 2) 幂等：同一 idempotencyKey 命中且请求体一致 -> 重放同一回执
  const existing = repo.findByIdempotencyKey(command.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      fail(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey ${command.idempotencyKey} 已被不同的请求体占用`,
        'idempotencyKey',
      );
    }
    return buildResponse(existing, true);
  }

  // 3) service：CAS 前置校验 + 版本推进
  const definitionId = command.payload.definition.id;
  const expectedVersion = command.payload.definition.expectedVersion;
  const ruleCounterKey = `rule:${definitionId}`;
  const controlCounterKey = `control:${definitionId}`;
  assertVersionMatches(repo, controlCounterKey, expectedVersion, 'payload.definition.expectedVersion');
  const ruleVersion = repo.advanceVersion(ruleCounterKey, expectedVersion);
  const controlVersion = repo.advanceVersion(controlCounterKey, expectedVersion);

  // 4) 生成回执并持久化
  const stored: StoredDemandDraft = {
    receiptId: randomUUID(),
    idempotencyKey: command.idempotencyKey,
    fingerprint,
    businessDate: command.businessDate,
    reason: command.reason,
    definitionId,
    ruleRevisionId: randomUUID(),
    ruleVersion,
    controlObjectId: randomUUID(),
    controlVersion,
    completedAt: formatTimestamp(now()),
  };
  repo.insert(stored);
  return buildResponse(stored, false);
}
