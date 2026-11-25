/**
 * rule.qualityExemptionScope.createDraft （模块 M-rule / 域 rule）
 *
 * 质量豁免范围（quality_exemption_scope）规则草稿创建命令。
 *
 * 本文件内按职责分区（可拆分但边界清晰）：
 *   - validation：入参逐字段校验（对齐冻结 schema），失败返回 INVALID_ARGUMENT + 字段路径
 *   - service   ：幂等去重（idempotencyKey + requestDigest）、内容摘要（canonical JSON + sha256）、回执编排
 *   - repo      ：InMemory 实现（草稿表 + 幂等表），可替换为真实持久化实现
 *
 * 契约（只读、已冻结）：
 *   cloud/contracts/schemas/rule.qualityExemptionScope.createDraft.request.schema.json
 *   cloud/contracts/schemas/rule.qualityExemptionScope.createDraft.response.schema.json
 */

import { createHash, randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

export const COMMAND_CODE = 'rule.qualityExemptionScope.createDraft' as const;
export const SCHEMA_VERSION = 'u21-quality-policy.3' as const;
export const RULE_KIND = 'quality_exemption_scope' as const;
export const RESULT_KIND = 'quality_policy_draft' as const;

const BASIS_MODES = ['quality_set_scope', 'item_policy_scope'] as const;
const EXEMPTION_PURPOSES = ['production', 'specified_customer', 'specified_operation'] as const;
const ISSUED_STOCK_USE_LIFETIMES = ['until_consumed', 'fixed_deadline'] as const;

const MAX_VALIDITY_SECONDS_MIN = 1;
const MAX_VALIDITY_SECONDS_MAX = 31_536_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// 冻结契约中的“正 BIGINT 十进制字符串”约束（不经过 JS number）
const POSITIVE_BIGINT_PATTERN =
  /^(?:[1-9][0-9]{0,17}|9223372036854775807|[1-8][0-9]{18}|9[0-1][0-9]{17}|92[0-1][0-9]{16}|922[0-2][0-9]{15}|9223[0-2][0-9]{14}|92233[0-6][0-9]{13}|922337[0-1][0-9]{12}|92233720[0-2][0-9]{10}|922337203[0-5][0-9]{9}|9223372036[0-7][0-9]{8}|92233720368[0-4][0-9]{7}|922337203685[0-3][0-9]{6}|9223372036854[0-6][0-9]{5}|92233720368547[0-6][0-9]{4}|922337203685477[0-4][0-9]{3}|9223372036854775[0-7][0-9]{2}|922337203685477580[0-6])$/;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_DECIMAL_PATTERN = /^0(?:\.0+)?$/;

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export type ErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_KEY_CONFLICT' | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  path?: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: HandlerError };

export type BasisMode = (typeof BASIS_MODES)[number];
export type ExemptionPurpose = (typeof EXEMPTION_PURPOSES)[number];
export type IssuedStockUseLifetime = (typeof ISSUED_STOCK_USE_LIFETIMES)[number];

export interface DefinitionRef {
  id: string;
  /** 正 BIGINT 业务 CAS 的十进制字符串 */
  expectedVersion: string;
}

export interface MaximumAuthorizedQuantity {
  value: string;
  uomId: string;
}

export interface QualityExemptionScopeParameters {
  algorithm: 'mes.quality.exemption-scope.1';
  coverageMode: 'require_all_applicable_members';
  nonwaivableMode: 'deny_nonwaivable';
  allowedBasisModes: BasisMode[];
  allowedPurposes: ExemptionPurpose[];
  maxValiditySeconds: number;
  restoreLimitOnReversal?: boolean;
  restoreCondition: 'actual_return_to_original_lot_balance_entity_uom_scope';
  maximumAuthorizedQuantity?: MaximumAuthorizedQuantity | null;
  independentApproval: 'required';
  parameterProfile: 'quality_exemption_scope.parameters.v2';
  issuedStockUseLifetime: IssuedStockUseLifetime;
}

export interface CreateDraftPayload {
  definition: DefinitionRef;
  profileRevisionId: string;
  engineManifestRevisionId: string;
  ruleKind: typeof RULE_KIND;
  parameters: QualityExemptionScopeParameters;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
}

export interface AffectedObject {
  objectType: 'domain_draft';
  objectId: string;
  committedVersion: string;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  completedAt: string;
  idempotencyKey: string;
  replayed: boolean;
  resultKind: typeof RESULT_KIND;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  draftId: string;
  draftRevisionId: string;
  version: string;
  definitionId: string;
  contentDigest: string;
  schemaRevisionId: string;
  ruleKind: typeof RULE_KIND;
  profileAdoptionId: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

class ValidationError extends Error {
  readonly path: string;

  constructor(path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.name = 'ValidationError';
    this.path = path;
  }
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function requireKey(record: Record<string, unknown>, key: string, path: string): unknown {
  const value = record[key];
  if (value === undefined) {
    throw new ValidationError(`${path}.${key}`, 'is required');
  }
  return value;
}

function assertNoExtraKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new ValidationError(`${path}.${key}`, 'is not an allowed property');
    }
  }
}

function asString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new ValidationError(path, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    throw new ValidationError(
      path,
      `length must be between ${minLength} and ${maxLength} characters`,
    );
  }
  return value;
}

function asBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ValidationError(path, 'must be a boolean');
  }
  return value;
}

function asInteger(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ValidationError(path, 'must be an integer');
  }
  if (value < min || value > max) {
    throw new ValidationError(path, `must be between ${min} and ${max}`);
  }
  return value;
}

function asConst<T extends string>(value: unknown, path: string, expected: T): T {
  if (value !== expected) {
    throw new ValidationError(path, `must equal ${JSON.stringify(expected)}`);
  }
  return expected;
}

function asEnum<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new ValidationError(path, `must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function asEnumArray<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
  minItems: number,
  maxItems: number,
): T[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(path, 'must be an array');
  }
  if (value.length < minItems || value.length > maxItems) {
    throw new ValidationError(path, `must contain between ${minItems} and ${maxItems} items`);
  }
  const seen = new Set<string>();
  const collected: T[] = [];
  value.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== 'string' || !allowed.includes(item as T)) {
      throw new ValidationError(itemPath, `must be one of ${allowed.join(', ')}`);
    }
    if (seen.has(item)) {
      throw new ValidationError(itemPath, 'must be unique');
    }
    seen.add(item);
    collected.push(item as T);
  });
  return collected;
}

function asUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new ValidationError(path, 'must be a valid uuid');
  }
  return value;
}

function asPositiveBigintString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !POSITIVE_BIGINT_PATTERN.test(value)) {
    throw new ValidationError(
      path,
      'must be a positive BIGINT decimal string (1..9223372036854775807)',
    );
  }
  return value;
}

function asBusinessDate(value: unknown, path: string): string {
  const raw = asString(value, path, 10, 10);
  if (!DATE_PATTERN.test(raw)) {
    throw new ValidationError(path, 'must match format date (YYYY-MM-DD)');
  }
  const parts = raw.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw new ValidationError(path, 'is not a real calendar date');
  }
  return raw;
}

function asMaximumAuthorizedQuantity(
  value: unknown,
  path: string,
): MaximumAuthorizedQuantity | null {
  if (value === null) {
    return null;
  }
  const record = asRecord(value, path);
  assertNoExtraKeys(record, ['value', 'uomId'], path);
  const raw = asString(requireKey(record, 'value', path), `${path}.value`, 1, 21);
  if (!DECIMAL_PATTERN.test(raw) || ZERO_DECIMAL_PATTERN.test(raw)) {
    throw new ValidationError(
      `${path}.value`,
      'must be a positive decimal string with at most 14 integer and 6 fractional digits',
    );
  }
  const uomId = asUuid(requireKey(record, 'uomId', path), `${path}.uomId`);
  return { value: raw, uomId };
}

function parseParameters(value: unknown, path: string): QualityExemptionScopeParameters {
  const record = asRecord(value, path);

  const parameters: QualityExemptionScopeParameters = {
    algorithm: asConst(
      requireKey(record, 'algorithm', path),
      `${path}.algorithm`,
      'mes.quality.exemption-scope.1',
    ),
    coverageMode: asConst(
      requireKey(record, 'coverageMode', path),
      `${path}.coverageMode`,
      'require_all_applicable_members',
    ),
    nonwaivableMode: asConst(
      requireKey(record, 'nonwaivableMode', path),
      `${path}.nonwaivableMode`,
      'deny_nonwaivable',
    ),
    allowedBasisModes: asEnumArray(
      requireKey(record, 'allowedBasisModes', path),
      `${path}.allowedBasisModes`,
      BASIS_MODES,
      1,
      2,
    ),
    allowedPurposes: asEnumArray(
      requireKey(record, 'allowedPurposes', path),
      `${path}.allowedPurposes`,
      EXEMPTION_PURPOSES,
      1,
      3,
    ),
    maxValiditySeconds: asInteger(
      requireKey(record, 'maxValiditySeconds', path),
      `${path}.maxValiditySeconds`,
      MAX_VALIDITY_SECONDS_MIN,
      MAX_VALIDITY_SECONDS_MAX,
    ),
    restoreCondition: asConst(
      requireKey(record, 'restoreCondition', path),
      `${path}.restoreCondition`,
      'actual_return_to_original_lot_balance_entity_uom_scope',
    ),
    independentApproval: asConst(
      requireKey(record, 'independentApproval', path),
      `${path}.independentApproval`,
      'required',
    ),
    parameterProfile: asConst(
      requireKey(record, 'parameterProfile', path),
      `${path}.parameterProfile`,
      'quality_exemption_scope.parameters.v2',
    ),
    issuedStockUseLifetime: asEnum(
      requireKey(record, 'issuedStockUseLifetime', path),
      `${path}.issuedStockUseLifetime`,
      ISSUED_STOCK_USE_LIFETIMES,
    ),
  };

  const restoreLimitOnReversal = record['restoreLimitOnReversal'];
  if (restoreLimitOnReversal !== undefined) {
    parameters.restoreLimitOnReversal = asBoolean(
      restoreLimitOnReversal,
      `${path}.restoreLimitOnReversal`,
    );
  }

  const maximumAuthorizedQuantity = record['maximumAuthorizedQuantity'];
  if (maximumAuthorizedQuantity !== undefined) {
    parameters.maximumAuthorizedQuantity = asMaximumAuthorizedQuantity(
      maximumAuthorizedQuantity,
      `${path}.maximumAuthorizedQuantity`,
    );
  }

  return parameters;
}

function parsePayload(value: unknown, path: string): CreateDraftPayload {
  const record = asRecord(value, path);

  const definitionPath = `${path}.definition`;
  const definitionRecord = asRecord(requireKey(record, 'definition', path), definitionPath);
  assertNoExtraKeys(definitionRecord, ['id', 'expectedVersion'], definitionPath);

  const definition: DefinitionRef = {
    id: asUuid(requireKey(definitionRecord, 'id', definitionPath), `${definitionPath}.id`),
    expectedVersion: asPositiveBigintString(
      requireKey(definitionRecord, 'expectedVersion', definitionPath),
      `${definitionPath}.expectedVersion`,
    ),
  };

  const profileRevisionId = asUuid(
    requireKey(record, 'profileRevisionId', path),
    `${path}.profileRevisionId`,
  );
  const engineManifestRevisionId = asUuid(
    requireKey(record, 'engineManifestRevisionId', path),
    `${path}.engineManifestRevisionId`,
  );
  const ruleKind = asConst(requireKey(record, 'ruleKind', path), `${path}.ruleKind`, RULE_KIND);
  const parameters = parseParameters(requireKey(record, 'parameters', path), `${path}.parameters`);

  return { definition, profileRevisionId, engineManifestRevisionId, ruleKind, parameters };
}

const REQUEST_ROOT_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
] as const;

function parseCreateDraftRequest(raw: unknown): CreateDraftRequest {
  const root = asRecord(raw, '$');
  assertNoExtraKeys(root, REQUEST_ROOT_KEYS, '$');

  return {
    schemaVersion: asConst(
      requireKey(root, 'schemaVersion', '$'),
      '$.schemaVersion',
      SCHEMA_VERSION,
    ),
    idempotencyKey: asString(requireKey(root, 'idempotencyKey', '$'), '$.idempotencyKey', 1, 128),
    businessDate: asBusinessDate(requireKey(root, 'businessDate', '$'), '$.businessDate'),
    reason: asString(requireKey(root, 'reason', '$'), '$.reason', 1, 2000),
    payload: parsePayload(requireKey(root, 'payload', '$'), '$.payload'),
  };
}

export function validateCreateDraftRequest(raw: unknown): Result<CreateDraftRequest> {
  try {
    return { ok: true, value: parseCreateDraftRequest(raw) };
  } catch (error) {
    if (error instanceof ValidationError) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: error.message, path: error.path },
      };
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* 工具：canonical json / digest / 时间戳                              */
/* ------------------------------------------------------------------ */

function canonicalJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('non-finite number cannot be canonicalised');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  throw new Error(`unsupported value type in canonical json: ${typeof value}`);
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 输出 YYYY-MM-DDTHH:mm:ss.ffffffZ（6 位微秒，契约要求） */
export function formatMicroUtc(date: Date): string {
  const iso = date.toISOString();
  const matched = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/.exec(iso);
  if (matched === null) {
    throw new Error(`cannot format timestamp: ${iso}`);
  }
  const secondsPart = matched[1] ?? '';
  const millisPart = matched[2] ?? '000';
  return `${secondsPart}.${millisPart}000Z`;
}

/* ------------------------------------------------------------------ */
/* repo（数据访问）                                                     */
/* ------------------------------------------------------------------ */

export interface DomainDraftRecord {
  draftId: string;
  draftRevisionId: string;
  version: string;
  definitionId: string;
  contentDigest: string;
  schemaRevisionId: string;
  profileAdoptionId: string;
  businessDate: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface IdempotencyRecord {
  requestDigest: string;
  response: CreateDraftResponse;
}

export interface QualityExemptionScopeDraftRepo {
  findIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(key: string, record: IdempotencyRecord): void;
  insertDraft(record: DomainDraftRecord): void;
  findDraft(draftId: string): DomainDraftRecord | undefined;
  countDrafts(): number;
}

export class InMemoryQualityExemptionScopeDraftRepo implements QualityExemptionScopeDraftRepo {
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly drafts = new Map<string, DomainDraftRecord>();

  findIdempotency(key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(key);
  }

  saveIdempotency(key: string, record: IdempotencyRecord): void {
    this.idempotency.set(key, record);
  }

  insertDraft(record: DomainDraftRecord): void {
    if (this.drafts.has(record.draftId)) {
      throw new Error(`draft ${record.draftId} already exists`);
    }
    this.drafts.set(record.draftId, record);
  }

  findDraft(draftId: string): DomainDraftRecord | undefined {
    return this.drafts.get(draftId);
  }

  countDrafts(): number {
    return this.drafts.size;
  }
}

/* ------------------------------------------------------------------ */
/* handler（校验 + 编排 + 业务）                                        */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  repo: QualityExemptionScopeDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export type HandlerOutcome =
  | { ok: true; httpStatus: 200; body: CreateDraftResponse }
  | { ok: false; httpStatus: 400 | 409 | 500; error: HandlerError };

export type CreateDraftHandler = (raw: unknown) => HandlerOutcome;

export function createCreateDraftHandler(deps: HandlerDeps): CreateDraftHandler {
  const repo = deps.repo;
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  return function handleCreateDraft(raw: unknown): HandlerOutcome {
    const validated = validateCreateDraftRequest(raw);
    if (!validated.ok) {
      return { ok: false, httpStatus: 400, error: validated.error };
    }
    const request = validated.value;

    try {
      const requestDigest = sha256Hex(
        canonicalJson({
          businessDate: request.businessDate,
          payload: request.payload,
          reason: request.reason,
          schemaVersion: request.schemaVersion,
        }),
      );

      const previous = repo.findIdempotency(request.idempotencyKey);
      if (previous !== undefined) {
        if (previous.requestDigest !== requestDigest) {
          return {
            ok: false,
            httpStatus: 409,
            error: {
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              message: `idempotencyKey ${JSON.stringify(
                request.idempotencyKey,
              )} was already used by a different request body`,
              path: 'idempotencyKey',
            },
          };
        }
        const replayed: CreateDraftResponse = {
          status: previous.response.status,
          receipt: { ...previous.response.receipt, replayed: true },
          result: { ...previous.response.result },
        };
        return { ok: true, httpStatus: 200, body: replayed };
      }

      const version = '1';
      const draftId = newId();
      const draftRevisionId = newId();
      const schemaRevisionId = newId();
      const profileAdoptionId = newId();
      const receiptId = newId();
      const completedAt = formatMicroUtc(now());
      const contentDigest = sha256Hex(canonicalJson(request.payload));

      const draft: DomainDraftRecord = {
        draftId,
        draftRevisionId,
        version,
        definitionId: request.payload.definition.id,
        contentDigest,
        schemaRevisionId,
        profileAdoptionId,
        businessDate: request.businessDate,
        idempotencyKey: request.idempotencyKey,
        createdAt: completedAt,
      };

      const response: CreateDraftResponse = {
        status: 'completed',
        receipt: {
          receiptId,
          commandCode: COMMAND_CODE,
          completedAt,
          idempotencyKey: request.idempotencyKey,
          replayed: false,
          resultKind: RESULT_KIND,
          affectedObjects: [
            { objectType: 'domain_draft', objectId: draftId, committedVersion: version },
          ],
        },
        result: {
          draftId,
          draftRevisionId,
          version,
          definitionId: request.payload.definition.id,
          contentDigest,
          schemaRevisionId,
          ruleKind: RULE_KIND,
          profileAdoptionId,
        },
      };

      repo.insertDraft(draft);
      repo.saveIdempotency(request.idempotencyKey, { requestDigest, response });

      return { ok: true, httpStatus: 200, body: response };
    } catch (error) {
      return {
        ok: false,
        httpStatus: 500,
        error: {
          code: 'INTERNAL_ERROR',
          message:
            error instanceof Error ? error.message : 'unexpected failure while creating draft',
        },
      };
    }
  };
}

/** 默认单例（进程内内存 repo），真实部署时用 createCreateDraftHandler 注入持久化 repo */
export const handleCreateDraft: CreateDraftHandler = createCreateDraftHandler({
  repo: new InMemoryQualityExemptionScopeDraftRepo(),
});
