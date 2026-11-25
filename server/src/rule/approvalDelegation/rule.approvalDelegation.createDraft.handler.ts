/**
 * rule.approvalDelegation.createDraft
 *
 * 分层职责（单文件内实现，但边界清晰）：
 *  - handler：入参校验（parseCreateDraftRequest）+ 编排 + 错误码
 *  - service：业务规则（幂等重放、业务版本 CAS、双对象回执组装）
 *  - repo：数据访问（InMemoryRuleApprovalDelegationRepo，可替换实现）
 *
 * 契约来源（只读）：cloud/contracts/schemas/rule.approvalDelegation.createDraft.request.schema.json
 *                   cloud/contracts/schemas/rule.approvalDelegation.createDraft.response.schema.json
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.approvalDelegation.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const RESULT_KIND = 'native_rule_authored' as const;

export type RuleApprovalDelegationErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL';

export class RuleApprovalDelegationError extends Error {
  readonly code: RuleApprovalDelegationErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: RuleApprovalDelegationErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RuleApprovalDelegationError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, RuleApprovalDelegationError.prototype);
  }
}

/* ------------------------------------------------------------------ */
/* 契约正则（与冻结 schema 保持逐字一致）                              */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIGINT_DECIMAL_RE =
  /^(?:[1-9][0-9]{0,17}|9223372036854775807|[1-8][0-9]{18}|9[0-1][0-9]{17}|92[0-1][0-9]{16}|922[0-2][0-9]{15}|9223[0-2][0-9]{14}|92233[0-6][0-9]{13}|922337[0-1][0-9]{12}|92233720[0-2][0-9]{10}|922337203[0-5][0-9]{9}|9223372036[0-7][0-9]{8}|92233720368[0-4][0-9]{7}|922337203685[0-3][0-9]{6}|9223372036854[0-6][0-9]{5}|92233720368547[0-6][0-9]{4}|922337203685477[0-4][0-9]{3}|9223372036854775[0-7][0-9]{2}|922337203685477580[0-6])$/;
const QUANTITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const BUSINESS_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MICROS_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const DECIMAL_DIGITS_RE = /^[0-9]+$/;

/* ------------------------------------------------------------------ */
/* 请求类型                                                            */
/* ------------------------------------------------------------------ */

export interface CreateDraftDefinition {
  id: string;
  expectedVersion: string;
}

export interface RevisionRefInput {
  id: string;
  expectedVersion: number;
}

export interface MaximumQuantity {
  value: string;
  uomId: string;
}

export interface CreateDraftParameters {
  roleSeparation?: 'independent' | 'approved_dual_role_exception';
  delegationMaximumHours?: number;
  maximumQuantity?: MaximumQuantity;
  maximumAmount?: string;
  currencyCode?: string;
  scopePolicyRevision?: RevisionRefInput;
  exceptionEvidencePolicyRevision?: RevisionRefInput;
  /** schema 为冻结契约，参数集合未来可能扩展：未知键按前向兼容忽略，不参与领域校验 */
  [key: string]: unknown;
}

export interface CreateDraftPayload {
  parameterFamily: 'approvalDelegation';
  definition: CreateDraftDefinition;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters?: CreateDraftParameters;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate?: string;
  reason?: string;
  payload: CreateDraftPayload;
}

/* ------------------------------------------------------------------ */
/* 响应类型                                                            */
/* ------------------------------------------------------------------ */

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: { kind: 'cas'; committedVersion: string };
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

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

function invalid(message: string, details: Record<string, unknown> = {}): RuleApprovalDelegationError {
  return new RuleApprovalDelegationError('INVALID_ARGUMENT', message, details);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw invalid(`${path} 必须是对象`, { path });
  }
  return value;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path} 存在未定义字段: ${key}`, { path, key });
    }
  }
}

function assertString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalid(`${path} 必须是字符串`, { path });
  }
  if (value.length < minLength || value.length > maxLength) {
    throw invalid(`${path} 长度必须在 ${minLength}..${maxLength} 之间`, { path, length: value.length });
  }
  return value;
}

function assertUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw invalid(`${path} 必须是 uuid`, { path });
  }
  return value;
}

function assertBigintDecimalString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !BIGINT_DECIMAL_RE.test(value)) {
    throw invalid(`${path} 必须是正 BIGINT 十进制字符串（不使用 JS number）`, { path });
  }
  return value;
}

function assertPatternString(value: unknown, pattern: RegExp, path: string, hint: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw invalid(`${path} 格式非法（${hint}）`, { path });
  }
  return value;
}

function assertBusinessDate(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw invalid(`${path} 必须是 YYYY-MM-DD 字符串`, { path });
  }
  const matched = BUSINESS_DATE_RE.exec(value);
  if (!matched) {
    throw invalid(`${path} 必须是 YYYY-MM-DD 字符串`, { path });
  }
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw invalid(`${path} 不是合法日历日期`, { path, value });
  }
  return value;
}

function parseMinimumVersion(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid(`${path} 必须是 >= 1 的整数`, { path });
  }
  return value;
}

function parseRevisionRef(raw: unknown, path: string): RevisionRefInput {
  const ref = assertObject(raw, path);
  rejectUnknownKeys(ref, ['id', 'expectedVersion'], path);
  const id = assertUuid(ref.id, `${path}.id`);
  const expectedVersion = parseMinimumVersion(ref.expectedVersion, `${path}.expectedVersion`);
  return { id, expectedVersion };
}

function parseDefinition(raw: unknown): CreateDraftDefinition {
  const path = 'payload.definition';
  const definition = assertObject(raw, path);
  rejectUnknownKeys(definition, ['id', 'expectedVersion'], path);
  const id = assertUuid(definition.id, `${path}.id`);
  const expectedVersion = assertBigintDecimalString(definition.expectedVersion, `${path}.expectedVersion`);
  return { id, expectedVersion };
}

function parseParameters(raw: unknown): CreateDraftParameters {
  const path = 'payload.parameters';
  const source = assertObject(raw, path);
  const parsed: CreateDraftParameters = {};

  if (source.roleSeparation !== undefined) {
    const roleSeparation = source.roleSeparation;
    if (roleSeparation !== 'independent' && roleSeparation !== 'approved_dual_role_exception') {
      throw invalid(`${path}.roleSeparation 取值非法`, { path: `${path}.roleSeparation` });
    }
    parsed.roleSeparation = roleSeparation;
  }

  if (source.delegationMaximumHours !== undefined) {
    const hours = source.delegationMaximumHours;
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1) {
      throw invalid(`${path}.delegationMaximumHours 必须是 >= 1 的整数`, {
        path: `${path}.delegationMaximumHours`,
      });
    }
    parsed.delegationMaximumHours = hours;
  }

  if (source.maximumQuantity !== undefined) {
    const quantityPath = `${path}.maximumQuantity`;
    const quantity = assertObject(source.maximumQuantity, quantityPath);
    rejectUnknownKeys(quantity, ['value', 'uomId'], quantityPath);
    const value = assertPatternString(
      quantity.value,
      QUANTITY_RE,
      `${quantityPath}.value`,
      '数量最多 6 位小数',
    );
    if (!(Number(value) > 0)) {
      throw invalid(`${quantityPath}.value 必须严格大于 0`, { path: `${quantityPath}.value` });
    }
    const uomId = assertUuid(quantity.uomId, `${quantityPath}.uomId`);
    parsed.maximumQuantity = { value, uomId };
  }

  if (source.maximumAmount !== undefined) {
    parsed.maximumAmount = assertPatternString(
      source.maximumAmount,
      AMOUNT_RE,
      `${path}.maximumAmount`,
      'numeric(20,4) 原币金额，最多 4 位小数',
    );
  }

  if (source.currencyCode !== undefined) {
    parsed.currencyCode = assertPatternString(
      source.currencyCode,
      CURRENCY_RE,
      `${path}.currencyCode`,
      '三位大写货币代码',
    );
  }

  if (source.scopePolicyRevision !== undefined) {
    parsed.scopePolicyRevision = parseRevisionRef(
      source.scopePolicyRevision,
      `${path}.scopePolicyRevision`,
    );
  }

  if (source.exceptionEvidencePolicyRevision !== undefined) {
    parsed.exceptionEvidencePolicyRevision = parseRevisionRef(
      source.exceptionEvidencePolicyRevision,
      `${path}.exceptionEvidencePolicyRevision`,
    );
  }

  return parsed;
}

function parsePayload(raw: unknown): CreateDraftPayload {
  const path = 'payload';
  const payload = assertObject(raw, path);
  rejectUnknownKeys(
    payload,
    ['parameterFamily', 'definition', 'profileAdoptionId', 'engineManifestRevisionId', 'parameters'],
    path,
  );

  if (payload.parameterFamily !== 'approvalDelegation') {
    throw invalid(`${path}.parameterFamily 必须为 approvalDelegation`, {
      path: `${path}.parameterFamily`,
    });
  }
  if (payload.definition === undefined) {
    throw invalid(`${path}.definition 必填`, { path: `${path}.definition` });
  }

  const parsed: CreateDraftPayload = {
    parameterFamily: 'approvalDelegation',
    definition: parseDefinition(payload.definition),
  };

  if (payload.profileAdoptionId !== undefined) {
    parsed.profileAdoptionId = assertUuid(payload.profileAdoptionId, `${path}.profileAdoptionId`);
  }
  if (payload.engineManifestRevisionId !== undefined) {
    parsed.engineManifestRevisionId = assertUuid(
      payload.engineManifestRevisionId,
      `${path}.engineManifestRevisionId`,
    );
  }
  if (payload.parameters !== undefined) {
    parsed.parameters = parseParameters(payload.parameters);
  }

  return parsed;
}

/** 入参校验：任何非法输入都抛 INVALID_ARGUMENT，绝不进入业务分支 */
export function parseCreateDraftRequest(rawInput: unknown): CreateDraftRequest {
  const root = assertObject(rawInput, 'request');
  rejectUnknownKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], 'request');

  if (root.schemaVersion !== SCHEMA_VERSION) {
    throw invalid(`request.schemaVersion 必须为 ${SCHEMA_VERSION}`, { path: 'request.schemaVersion' });
  }
  if (root.idempotencyKey === undefined) {
    throw invalid('request.idempotencyKey 必填', { path: 'request.idempotencyKey' });
  }
  if (root.payload === undefined) {
    throw invalid('request.payload 必填', { path: 'request.payload' });
  }

  const parsed: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: assertString(root.idempotencyKey, 'request.idempotencyKey', 1, 128),
    payload: parsePayload(root.payload),
  };

  if (root.businessDate !== undefined) {
    parsed.businessDate = assertBusinessDate(root.businessDate, 'request.businessDate');
  }
  if (root.reason !== undefined) {
    parsed.reason = assertString(root.reason, 'request.reason', 1, 2000);
  }

  return parsed;
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return String(JSON.stringify(value));
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item === undefined) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
  }
  return `{${parts.join(',')}}`;
}

/** 十进制字符串自增（避免 JS number 精度问题，也不依赖 BigInt 运行时） */
function incrementDecimalString(value: string): string {
  if (!DECIMAL_DIGITS_RE.test(value)) {
    throw new RuleApprovalDelegationError('INTERNAL', `版本号必须是十进制字符串: ${value}`);
  }
  const digits = value.replace(/^0+(?=\d)/, '');
  let carried = 1;
  let output = '';
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const next = digits.charCodeAt(index) - 48 + carried;
    carried = next >= 10 ? 1 : 0;
    output = `${next % 10}${output}`;
  }
  return carried === 1 ? `1${output}` : output;
}

/** 契约要求 completedAt 为微秒精度 UTC，形如 2025-03-04T01:02:03.456000Z */
export function formatDateWithMicroseconds(date: Date): string {
  const iso = date.toISOString();
  const dotIndex = iso.indexOf('.');
  const head = iso.slice(0, dotIndex);
  const milliseconds = iso.slice(dotIndex + 1, iso.length - 1);
  return `${head}.${milliseconds}000Z`;
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface RevisionControlRecord {
  objectId: string;
  version: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface RuleApprovalDelegationRepo {
  findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
  getBusinessRuleVersion(businessRuleId: string): Promise<string | undefined>;
  saveBusinessRuleVersion(businessRuleId: string, version: string): Promise<void>;
  getRevisionControl(businessRuleId: string): Promise<RevisionControlRecord | undefined>;
  saveRevisionControl(businessRuleId: string, record: RevisionControlRecord): Promise<void>;
}

export class InMemoryRuleApprovalDelegationRepo implements RuleApprovalDelegationRepo {
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();
  private readonly businessRuleVersions = new Map<string, string>();
  private readonly revisionControls = new Map<string, RevisionControlRecord>();

  async findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotencyRecords.get(idempotencyKey);
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    this.idempotencyRecords.set(record.idempotencyKey, record);
  }

  async getBusinessRuleVersion(businessRuleId: string): Promise<string | undefined> {
    return this.businessRuleVersions.get(businessRuleId);
  }

  async saveBusinessRuleVersion(businessRuleId: string, version: string): Promise<void> {
    this.businessRuleVersions.set(businessRuleId, version);
  }

  async getRevisionControl(businessRuleId: string): Promise<RevisionControlRecord | undefined> {
    return this.revisionControls.get(businessRuleId);
  }

  async saveRevisionControl(businessRuleId: string, record: RevisionControlRecord): Promise<void> {
    this.revisionControls.set(businessRuleId, record);
  }
}

let defaultRepo: RuleApprovalDelegationRepo | undefined;

function resolveDefaultRepo(): RuleApprovalDelegationRepo {
  if (!defaultRepo) {
    defaultRepo = new InMemoryRuleApprovalDelegationRepo();
  }
  return defaultRepo;
}

export function setDefaultRuleApprovalDelegationRepo(repo: RuleApprovalDelegationRepo): void {
  defaultRepo = repo;
}

/* ------------------------------------------------------------------ */
/* 响应自检（契约对齐，出错按 INTERNAL 处理）                          */
/* ------------------------------------------------------------------ */

export function assertValidCreateDraftResponse(response: CreateDraftResponse): void {
  const fail = (message: string): never => {
    throw new RuleApprovalDelegationError('INTERNAL', `响应不符合契约: ${message}`);
  };

  if (String(response.status) !== 'completed') {
    fail('status 必须为 completed');
  }
  const receipt = response.receipt;
  if (!UUID_RE.test(receipt.receiptId)) {
    fail('receipt.receiptId 必须是 uuid');
  }
  if (String(receipt.commandCode) !== COMMAND_CODE) {
    fail('receipt.commandCode 不匹配');
  }
  if (receipt.idempotencyKey.length < 1 || receipt.idempotencyKey.length > 128) {
    fail('receipt.idempotencyKey 长度非法');
  }
  if (!MICROS_TIMESTAMP_RE.test(receipt.completedAt)) {
    fail('receipt.completedAt 必须是微秒精度 UTC 时间');
  }
  if (String(receipt.resultKind) !== RESULT_KIND) {
    fail('receipt.resultKind 不匹配');
  }
  if (typeof receipt.replayed !== 'boolean') {
    fail('receipt.replayed 必须是 boolean');
  }
  const affected = receipt.affectedObjects;
  if (affected.length !== 2) {
    fail('receipt.affectedObjects 必须恰好 2 项');
  }
  const objectTypes = affected.map((item) => String(item.objectType));
  if (!objectTypes.includes('business_rule_revision') || !objectTypes.includes('rule_revision_control')) {
    fail('receipt.affectedObjects 必须同时包含 business_rule_revision 与 rule_revision_control');
  }
  for (const item of affected) {
    if (!UUID_RE.test(item.objectId)) {
      fail('affectedObjects.objectId 必须是 uuid');
    }
    if (String(item.revisionRef.kind) !== 'cas') {
      fail('affectedObjects.revisionRef.kind 必须为 cas');
    }
    if (!BIGINT_DECIMAL_RE.test(item.revisionRef.committedVersion)) {
      fail('affectedObjects.revisionRef.committedVersion 非法');
    }
  }
  if (!UUID_RE.test(response.result.ruleRevisionId)) {
    fail('result.ruleRevisionId 必须是 uuid');
  }
  if (!BIGINT_DECIMAL_RE.test(response.result.ruleVersion)) {
    fail('result.ruleVersion 非法');
  }
}

/* ------------------------------------------------------------------ */
/* handler + service                                                   */
/* ------------------------------------------------------------------ */

export interface HandlerDependencies {
  repo?: RuleApprovalDelegationRepo;
  now?: () => Date;
  generateId?: () => string;
}

function buildReplayResponse(stored: CreateDraftResponse): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      ...stored.receipt,
      replayed: true,
      affectedObjects: stored.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { kind: item.revisionRef.kind, committedVersion: item.revisionRef.committedVersion },
      })),
    },
    result: {
      ruleRevisionId: stored.result.ruleRevisionId,
      ruleVersion: stored.result.ruleVersion,
    },
  };
}

export async function handleRuleApprovalDelegationCreateDraft(
  rawInput: unknown,
  dependencies: HandlerDependencies = {},
): Promise<CreateDraftResponse> {
  // 1) 入参校验（失败即 INVALID_ARGUMENT，不触碰仓储）
  const request = parseCreateDraftRequest(rawInput);

  const repo = dependencies.repo ?? resolveDefaultRepo();
  const now = dependencies.now ?? (() => new Date());
  const generateId = dependencies.generateId ?? (() => randomUUID());

  const fingerprint = stableStringify(request);

  // 2) 幂等：同 key 同体 → 重放；同 key 异体 → 冲突
  const existing = await repo.findIdempotencyRecord(request.idempotencyKey);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw new RuleApprovalDelegationError(
        'IDEMPOTENCY_CONFLICT',
        '同一 idempotencyKey 携带了不同的请求体',
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return buildReplayResponse(existing.response);
  }

  // 3) 业务版本 CAS
  const definition = request.payload.definition;
  const currentVersion = (await repo.getBusinessRuleVersion(definition.id)) ?? definition.expectedVersion;
  if (currentVersion !== definition.expectedVersion) {
    throw new RuleApprovalDelegationError('VERSION_CONFLICT', '业务规则版本 CAS 冲突', {
      ruleRevisionId: definition.id,
      expectedVersion: definition.expectedVersion,
      currentVersion,
    });
  }

  const committedRuleVersion = incrementDecimalString(currentVersion);

  // 4) 规则修订控制行：同一规则只保留一条，版本独立 CAS
  const existingControl = await repo.getRevisionControl(definition.id);
  const control: RevisionControlRecord = existingControl ?? { objectId: generateId(), version: '0' };
  const committedControlVersion = incrementDecimalString(control.version);

  // 5) 双对象回执
  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: generateId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatDateWithMicroseconds(now()),
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: definition.id,
          revisionRef: { kind: 'cas', committedVersion: committedRuleVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: control.objectId,
          revisionRef: { kind: 'cas', committedVersion: committedControlVersion },
        },
      ],
    },
    result: {
      ruleRevisionId: definition.id,
      ruleVersion: committedRuleVersion,
    },
  };

  assertValidCreateDraftResponse(response);

  // 6) 持久化（版本先落，幂等记录最后落，保证重放态与提交态一致）
  await repo.saveBusinessRuleVersion(definition.id, committedRuleVersion);
  await repo.saveRevisionControl(definition.id, {
    objectId: control.objectId,
    version: committedControlVersion,
  });
  await repo.saveIdempotencyRecord({
    idempotencyKey: request.idempotencyKey,
    fingerprint,
    response,
  });

  return response;
}

export default handleRuleApprovalDelegationCreateDraft;
