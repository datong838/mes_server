import { createHash } from 'node:crypto';

/**
 * rule.shipmentPolicy.createDraft
 *
 * 冻结契约（只读）：cloud/contracts/schemas/rule.shipmentPolicy.createDraft.request.schema.json
 * business 部分引用 urn:mrpmes:shipment437:createDraft.business。
 *
 * 分层说明（同文件内分层，职责边界明确）：
 * - handler：入参校验 + 编排 + 错误码映射
 * - service：草稿装配 / 幂等判定
 * - repo：InMemoryShipmentPolicyDraftRepo（数据访问，可替换）
 */

/** 命令码（契约 const） */
export const COMMAND_CODE = 'rule.shipmentPolicy.createDraft' as const;
/** 逻辑设计版本（契约 const） */
export const SCHEMA_VERSION = 'mes.shipment-policy-logical.design.437.1' as const;
/** 动作变体键（契约 const） */
export const ACTION_VARIANT_KEY = 'AV432-af1388eac97351f66393' as const;
/** business 子 schema 引用 */
export const BUSINESS_SCHEMA_REF = 'urn:mrpmes:shipment437:createDraft.business' as const;

/** 对外错误码 */
export type RuleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

/** business 校验通过后的规范化输入 */
export interface CreateDraftBusinessInput {
  policyCode: string;
  policyName: string;
  carrierCode?: string;
  effectiveFrom: string;
  effectiveTo?: string;
  remark?: string;
}

/** 契约请求体（规范化后） */
export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  actionVariantKey: typeof ACTION_VARIANT_KEY;
  commandCode: typeof COMMAND_CODE;
  business: CreateDraftBusinessInput;
  idempotencyKey: string;
}

/** 草稿聚合根（响应载体） */
export interface ShipmentPolicyDraft {
  draftId: string;
  policyCode: string;
  policyName: string;
  carrierCode: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  remark: string | null;
  status: 'DRAFT';
  version: number;
  createdAt: string;
}

/** 契约响应体 */
export interface CreateDraftResponse {
  commandCode: typeof COMMAND_CODE;
  schemaVersion: typeof SCHEMA_VERSION;
  actionVariantKey: typeof ACTION_VARIANT_KEY;
  idempotencyKey: string;
  idempotent: boolean;
  draft: ShipmentPolicyDraft;
}

/** 失败响应体 */
export interface CreateDraftErrorBody {
  commandCode: typeof COMMAND_CODE;
  errorCode: RuleErrorCode;
  message: string;
  details?: string[];
}

export type HandlerResult =
  | { ok: true; status: number; body: CreateDraftResponse }
  | { ok: false; status: number; body: CreateDraftErrorBody };

/** 幂等记录（repo 持久化单元） */
export interface ShipmentPolicyDraftRecord {
  request: CreateDraftRequest;
  fingerprint: string;
  response: CreateDraftResponse;
}

/** 数据访问抽象 */
export interface ShipmentPolicyDraftRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ShipmentPolicyDraftRecord | undefined>;
  save(record: ShipmentPolicyDraftRecord): Promise<void>;
  nextSequence(): Promise<number>;
}

/** 默认内存实现（可被真实 DB 适配器替换） */
export class InMemoryShipmentPolicyDraftRepo implements ShipmentPolicyDraftRepo {
  private readonly records = new Map<string, ShipmentPolicyDraftRecord>();
  private sequence = 0;

  async findByIdempotencyKey(idempotencyKey: string): Promise<ShipmentPolicyDraftRecord | undefined> {
    return this.records.get(idempotencyKey);
  }

  async save(record: ShipmentPolicyDraftRecord): Promise<void> {
    this.records.set(record.request.idempotencyKey, record);
  }

  async nextSequence(): Promise<number> {
    this.sequence += 1;
    return this.sequence;
  }

  /** 仅用于测试/运维观测 */
  get size(): number {
    return this.records.size;
  }

  /** 仅用于测试 */
  reset(): void {
    this.records.clear();
    this.sequence = 0;
  }
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

const TOP_LEVEL_KEYS: readonly string[] = [
  'schemaVersion',
  'actionVariantKey',
  'commandCode',
  'business',
  'idempotencyKey',
];

const BUSINESS_KEYS: readonly string[] = [
  'policyCode',
  'policyName',
  'carrierCode',
  'effectiveFrom',
  'effectiveTo',
  'remark',
];

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const POLICY_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

type JsonObject = Record<string, unknown>;

export interface ValidationSuccess {
  ok: true;
  value: CreateDraftRequest;
}

export interface ValidationFailure {
  ok: false;
  issues: string[];
}

export type ValidationResult = ValidationSuccess | ValidationFailure;

interface StringRule {
  min?: number;
  max?: number;
  pattern?: RegExp;
  patternHint?: string;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRequiredString(
  value: unknown,
  path: string,
  issues: string[],
  rule: StringRule = {},
): string | undefined {
  if (typeof value !== 'string') {
    issues.push(`${path} is required and must be a string`);
    return undefined;
  }
  const min = rule.min ?? 1;
  const max = rule.max ?? 1024;
  const normalized = value.trim();
  if (normalized.length < min || normalized.length > max) {
    issues.push(`${path} must contain between ${min} and ${max} characters`);
    return undefined;
  }
  if (rule.pattern !== undefined && !rule.pattern.test(normalized)) {
    issues.push(
      rule.patternHint !== undefined
        ? `${path} has an invalid format: ${rule.patternHint}`
        : `${path} has an invalid format`,
    );
    return undefined;
  }
  return normalized;
}

function readOptionalString(
  value: unknown,
  path: string,
  issues: string[],
  rule: StringRule = {},
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return readRequiredString(value, path, issues, rule);
}

/** 校验 ISO-8601 日历日期（YYYY-MM-DD）并返回时间戳 */
function parseIsoDate(value: string): number | undefined {
  if (!ISO_DATE_PATTERN.test(value)) {
    return undefined;
  }
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    return undefined;
  }
  const roundTrip = new Date(ms).toISOString().slice(0, 10);
  return roundTrip === value ? ms : undefined;
}

function parseBusiness(raw: JsonObject, issues: string[]): CreateDraftBusinessInput | undefined {
  const issuesBefore = issues.length;

  for (const key of Object.keys(raw)) {
    if (!BUSINESS_KEYS.includes(key)) {
      issues.push(`unexpected property "business.${key}" (business schema is closed)`);
    }
  }

  const policyCode = readRequiredString(raw.policyCode, 'business.policyCode', issues, {
    min: 1,
    max: 64,
    pattern: POLICY_CODE_PATTERN,
    patternHint: 'letters, digits, dot, underscore or dash; must start with a letter or digit',
  });
  const policyName = readRequiredString(raw.policyName, 'business.policyName', issues, {
    min: 1,
    max: 128,
  });
  const carrierCode = readOptionalString(raw.carrierCode, 'business.carrierCode', issues, {
    min: 1,
    max: 64,
  });
  const effectiveFromRaw = readRequiredString(raw.effectiveFrom, 'business.effectiveFrom', issues, {
    min: 10,
    max: 10,
  });
  const effectiveToRaw = readOptionalString(raw.effectiveTo, 'business.effectiveTo', issues, {
    min: 10,
    max: 10,
  });
  const remark = readOptionalString(raw.remark, 'business.remark', issues, { min: 1, max: 512 });

  let effectiveFrom: string | undefined;
  if (effectiveFromRaw !== undefined) {
    if (parseIsoDate(effectiveFromRaw) === undefined) {
      issues.push('business.effectiveFrom must be a valid ISO-8601 calendar date (YYYY-MM-DD)');
    } else {
      effectiveFrom = effectiveFromRaw;
    }
  }

  let effectiveTo: string | undefined;
  if (effectiveToRaw !== undefined) {
    if (parseIsoDate(effectiveToRaw) === undefined) {
      issues.push('business.effectiveTo must be a valid ISO-8601 calendar date (YYYY-MM-DD)');
    } else {
      effectiveTo = effectiveToRaw;
    }
  }

  if (effectiveFrom !== undefined && effectiveTo !== undefined && effectiveTo < effectiveFrom) {
    issues.push('business.effectiveTo must not be earlier than business.effectiveFrom');
  }

  if (
    issues.length > issuesBefore ||
    policyCode === undefined ||
    policyName === undefined ||
    effectiveFrom === undefined
  ) {
    return undefined;
  }

  const business: CreateDraftBusinessInput = { policyCode, policyName, effectiveFrom };
  if (carrierCode !== undefined) {
    business.carrierCode = carrierCode;
  }
  if (effectiveTo !== undefined) {
    business.effectiveTo = effectiveTo;
  }
  if (remark !== undefined) {
    business.remark = remark;
  }
  return business;
}

/** 校验 + 规范化请求体；调用方只在 ok=true 时继续编排 */
export function validateCreateDraftRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: ['request body must be a JSON object'] };
  }

  const issues: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.includes(key)) {
      issues.push(`unexpected property "${key}" at request root (additionalProperties=false)`);
    }
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push(`schemaVersion must be "${SCHEMA_VERSION}"`);
  }
  if (raw.actionVariantKey !== ACTION_VARIANT_KEY) {
    issues.push(`actionVariantKey must be "${ACTION_VARIANT_KEY}"`);
  }
  if (raw.commandCode !== COMMAND_CODE) {
    issues.push(`commandCode must be "${COMMAND_CODE}"`);
  }

  let idempotencyKey: string | undefined;
  if (typeof raw.idempotencyKey !== 'string') {
    issues.push('idempotencyKey is required and must be a string');
  } else if (raw.idempotencyKey.length < 1 || raw.idempotencyKey.length > 128) {
    issues.push('idempotencyKey must contain between 1 and 128 characters');
  } else {
    idempotencyKey = raw.idempotencyKey;
  }

  let business: CreateDraftBusinessInput | undefined;
  if (!isPlainObject(raw.business)) {
    issues.push('business is required and must be a JSON object');
  } else {
    business = parseBusiness(raw.business, issues);
  }

  if (issues.length > 0 || business === undefined || idempotencyKey === undefined) {
    return {
      ok: false,
      issues: issues.length > 0 ? issues : ['request payload failed validation'],
    };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      actionVariantKey: ACTION_VARIANT_KEY,
      commandCode: COMMAND_CODE,
      business,
      idempotencyKey,
    },
  };
}

/* ------------------------------------------------------------------ */
/* service 辅助                                                         */
/* ------------------------------------------------------------------ */

/** 幂等指纹：同一 idempotencyKey 下语义等价的请求必须得到相同指纹 */
export function fingerprintRequest(request: CreateDraftRequest): string {
  const canonical = JSON.stringify({
    commandCode: request.commandCode,
    schemaVersion: request.schemaVersion,
    actionVariantKey: request.actionVariantKey,
    business: {
      policyCode: request.business.policyCode,
      policyName: request.business.policyName,
      carrierCode: request.business.carrierCode ?? null,
      effectiveFrom: request.business.effectiveFrom,
      effectiveTo: request.business.effectiveTo ?? null,
      remark: request.business.remark ?? null,
    },
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function buildDraft(request: CreateDraftRequest, sequence: number, createdAt: string): ShipmentPolicyDraft {
  const suffix = String(sequence).padStart(6, '0');
  return {
    draftId: `SPD-${suffix}`,
    policyCode: request.business.policyCode,
    policyName: request.business.policyName,
    carrierCode: request.business.carrierCode ?? null,
    effectiveFrom: request.business.effectiveFrom,
    effectiveTo: request.business.effectiveTo ?? null,
    remark: request.business.remark ?? null,
    status: 'DRAFT',
    version: 1,
    createdAt,
  };
}

function failure(
  status: number,
  errorCode: RuleErrorCode,
  message: string,
  details?: string[],
): HandlerResult {
  const body: CreateDraftErrorBody = { commandCode: COMMAND_CODE, errorCode, message };
  if (details !== undefined && details.length > 0) {
    body.details = details;
  }
  return { ok: false, status, body };
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export type CreateDraftHandler = (input: unknown) => Promise<HandlerResult>;

export interface CreateDraftHandlerDeps {
  repo?: ShipmentPolicyDraftRepo;
  now?: () => Date;
}

/** 工厂：注入 repo / clock，便于测试与替换持久化实现 */
export function createCreateDraftHandler(deps: CreateDraftHandlerDeps = {}): CreateDraftHandler {
  const repo = deps.repo ?? new InMemoryShipmentPolicyDraftRepo();
  const now = deps.now ?? ((): Date => new Date());

  return async function execute(input: unknown): Promise<HandlerResult> {
    const validation = validateCreateDraftRequest(input);
    if (!validation.ok) {
      return failure(400, 'INVALID_ARGUMENT', 'request payload failed validation', validation.issues);
    }

    const request = validation.value;
    const fingerprint = fingerprintRequest(request);

    try {
      const existing = await repo.findByIdempotencyKey(request.idempotencyKey);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          return failure(
            409,
            'IDEMPOTENCY_CONFLICT',
            `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
          );
        }
        return { ok: true, status: 200, body: { ...existing.response, idempotent: true } };
      }

      const sequence = await repo.nextSequence();
      const createdAt = now().toISOString();
      const response: CreateDraftResponse = {
        commandCode: COMMAND_CODE,
        schemaVersion: SCHEMA_VERSION,
        actionVariantKey: ACTION_VARIANT_KEY,
        idempotencyKey: request.idempotencyKey,
        idempotent: false,
        draft: buildDraft(request, sequence, createdAt),
      };

      await repo.save({ request, fingerprint, response });
      return { ok: true, status: 201, body: response };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unexpected persistence failure';
      return failure(500, 'INTERNAL_ERROR', message);
    }
  };
}

/** 默认单例 handler（进程内共享内存 repo） */
export const handleCreateDraft: CreateDraftHandler = createCreateDraftHandler();
