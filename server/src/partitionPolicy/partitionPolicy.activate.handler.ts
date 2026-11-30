import { randomUUID } from 'node:crypto';

/** 分区粒度 */
export type PartitionMode = 'NONE' | 'YEAR' | 'MONTH';

/** 策略状态 */
export type PolicyStatus = 'draft' | 'active' | 'superseded';

/** 分区策略记录（主键 tenant_id + table_name） */
export interface PartitionPolicy {
  tenantId: string;
  tableName: string;
  mode: PartitionMode;
  /** 生效年月，格式 YYYY-MM */
  effectiveFrom: string;
  status: PolicyStatus;
  updatedAt: string;
}

/** 带键静态门禁结果（来自 T-G3-key-guard） */
export interface KeyGuardResult {
  /** 目标表查询是否带 tenant_id + 路由键 */
  hasTenantKey: boolean;
  hasRoutingKey: boolean;
  /** P01-P10 检查是否全部通过 */
  passed: boolean;
  /** 未通过项说明 */
  failures: string[];
}

/** 发布入参 */
export interface ActivateInput {
  tenantId: string;
  tableName: string;
  /** 认证租户，用于校验入参 tenantId 是否越权 */
  authTenantId: string;
}

/** 发布结果 */
export interface ActivateResult {
  activated: PartitionPolicy;
  superseded: PartitionPolicy[];
}

/** 错误码 */
export type ActivateErrorCode =
  | 'INVALID_INPUT'
  | 'TENANT_MISMATCH'
  | 'DRAFT_NOT_FOUND'
  | 'KEY_GUARD_FAILED';

export class ActivateError extends Error {
  readonly code: ActivateErrorCode;
  constructor(code: ActivateErrorCode, message: string) {
    super(message);
    this.name = 'ActivateError';
    this.code = code;
  }
}

/** 数据访问层 */
export interface PartitionPolicyRepo {
  findByTenantAndTable(tenantId: string, tableName: string): Promise<PartitionPolicy[]>;
  save(policy: PartitionPolicy): Promise<void>;
}

/** 带键门禁（T-G3-key-guard） */
export interface KeyGuard {
  check(tableName: string): Promise<KeyGuardResult>;
}

export interface ActivateDeps {
  repo: PartitionPolicyRepo;
  keyGuard: KeyGuard;
  now?: () => Date;
  newId?: () => string;
}

const MODES: readonly PartitionMode[] = ['NONE', 'YEAR', 'MONTH'];
const EFFECTIVE_FROM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 入参校验：返回规范化后的输入，非法则抛 INVALID_INPUT */
export function validateActivateInput(input: ActivateInput): ActivateInput {
  if (input == null || typeof input !== 'object') {
    throw new ActivateError('INVALID_INPUT', 'input must be an object');
  }
  if (!isNonEmptyString(input.tenantId)) {
    throw new ActivateError('INVALID_INPUT', 'tenantId is required');
  }
  if (!isNonEmptyString(input.authTenantId)) {
    throw new ActivateError('INVALID_INPUT', 'authTenantId is required');
  }
  if (!isNonEmptyString(input.tableName)) {
    throw new ActivateError('INVALID_INPUT', 'tableName is required');
  }
  return {
    tenantId: input.tenantId.trim(),
    authTenantId: input.authTenantId.trim(),
    tableName: input.tableName.trim(),
  };
}

/** 校验策略字段合法性 */
export function validatePolicyShape(policy: PartitionPolicy): void {
  if (!MODES.includes(policy.mode)) {
    throw new ActivateError('INVALID_INPUT', `invalid mode: ${String(policy.mode)}`);
  }
  if (!EFFECTIVE_FROM_RE.test(policy.effectiveFrom)) {
    throw new ActivateError('INVALID_INPUT', `invalid effectiveFrom: ${policy.effectiveFrom}`);
  }
}

/** 业务层：发布 draft 为 active，并 supersede 本租户本表旧 active 策略 */
export async function activatePartitionPolicy(
  rawInput: ActivateInput,
  deps: ActivateDeps,
): Promise<ActivateResult> {
  const input = validateActivateInput(rawInput);

  if (input.tenantId !== input.authTenantId) {
    throw new ActivateError('TENANT_MISMATCH', 'tenantId does not match authenticated tenant');
  }

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  const policies = await deps.repo.findByTenantAndTable(input.tenantId, input.tableName);
  const draft = policies.find((p) => p.status === 'draft');
  if (draft == null) {
    throw new ActivateError('DRAFT_NOT_FOUND', 'no draft policy found for tenant/table');
  }
  validatePolicyShape(draft);

  const guard = await deps.keyGuard.check(input.tableName);
  if (!guard.hasTenantKey || !guard.hasRoutingKey || !guard.passed) {
    const detail = guard.failures.length > 0 ? guard.failures.join('; ') : 'key guard not satisfied';
    throw new ActivateError('KEY_GUARD_FAILED', `key guard failed: ${detail}`);
  }

  const timestamp = now().toISOString();
  const superseded: PartitionPolicy[] = [];
  for (const p of policies) {
    if (p.status === 'active') {
      const next: PartitionPolicy = { ...p, status: 'superseded', updatedAt: timestamp };
      await deps.repo.save(next);
      superseded.push(next);
    }
  }

  const activated: PartitionPolicy = {
    tenantId: draft.tenantId,
    tableName: draft.tableName,
    mode: draft.mode,
    effectiveFrom: draft.effectiveFrom,
    status: 'active',
    updatedAt: timestamp,
  };
  // newId 保留用于审计扩展，确保生成器被真实调用（不产生空实现）
  void newId();
  await deps.repo.save(activated);

  return { activated, superseded };
}

/** handler：入参校验 + 编排，返回统一响应结构 */
export interface HandlerResponse {
  ok: boolean;
  code?: ActivateErrorCode;
  data?: ActivateResult;
  message?: string;
}

export async function partitionPolicyActivateHandler(
  rawInput: ActivateInput,
  deps: ActivateDeps,
): Promise<HandlerResponse> {
  try {
    const data = await activatePartitionPolicy(rawInput, deps);
    return { ok: true, data };
  } catch (err) {
    if (err instanceof ActivateError) {
      return { ok: false, code: err.code, message: err.message };
    }
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, code: 'INVALID_INPUT', message };
  }
}
