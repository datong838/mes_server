import type { PartitionMode, PartitionPolicy } from './partitionPolicy.activate.handler.js';

/** 路由输入：只按 created_at + tenant 定位，禁止无键路由 */
export interface RouteInput {
  tenantId: string;
  tableName: string;
  /** 行创建时间，ISO 字符串或 Date */
  createdAt: string | Date;
}

/** 路由结果 */
export interface RouteResult {
  tenantId: string;
  tableName: string;
  mode: PartitionMode;
  /** 目标分区名 */
  partition: string;
  /** 生效年月 YYYY-MM */
  effectiveFrom: string;
}

export type RouteErrorCode = 'INVALID_INPUT' | 'NO_ACTIVE_POLICY';

export class RouteError extends Error {
  readonly code: RouteErrorCode;
  constructor(code: RouteErrorCode, message: string) {
    super(message);
    this.name = 'RouteError';
    this.code = code;
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function toDate(value: string | Date): Date {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new RouteError('INVALID_INPUT', 'createdAt is not a valid date');
  }
  return d;
}

/** 解析生效年月 YYYY-MM 为 {year, month} */
export function parseEffectiveFrom(effectiveFrom: string): { year: number; month: number } {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(effectiveFrom);
  if (m == null) {
    throw new RouteError('INVALID_INPUT', `invalid effectiveFrom: ${effectiveFrom}`);
  }
  return { year: Number(m[1]), month: Number(m[2]) };
}

/** 判断某时间点是否已到达生效年月（到达后写新分区） */
export function isOnOrAfterEffective(createdAt: Date, effectiveFrom: string): boolean {
  const { year, month } = parseEffectiveFrom(effectiveFrom);
  const createdYm = createdAt.getUTCFullYear() * 100 + (createdAt.getUTCMonth() + 1);
  const effectiveYm = year * 100 + month;
  return createdYm >= effectiveYm;
}

/** 计算分区名：NONE 固定键值单一逻辑分区 / YEAR 按年 / MONTH 按年-月 */
export function computePartition(
  mode: PartitionMode,
  createdAt: Date,
  effectiveFrom: string,
): string {
  const year = createdAt.getUTCFullYear();
  const month = createdAt.getUTCMonth() + 1;
  switch (mode) {
    case 'NONE':
      return 'p_default';
    case 'YEAR':
      return `p_${year}`;
    case 'MONTH':
      return `p_${year}_${pad2(month)}`;
    default: {
      const exhaustive: never = mode;
      throw new RouteError('INVALID_INPUT', `unsupported mode: ${String(exhaustive)}`);
    }
  }
}

/** 从策略集合中挑选 active 策略 */
export function pickActivePolicy(policies: readonly PartitionPolicy[]): PartitionPolicy {
  const active = policies.find((p) => p.status === 'active');
  if (active == null) {
    throw new RouteError('NO_ACTIVE_POLICY', 'no active policy for tenant/table');
  }
  return active;
}

/**
 * 按 active 策略把写入路由到对应粒度分区。
 * 生效年月前写旧分区（按旧粒度），到达后写新分区；不改表结构、不迁移历史行。
 */
export function routeWrite(
  input: RouteInput,
  policies: readonly PartitionPolicy[],
): RouteResult {
  if (input == null || typeof input !== 'object') {
    throw new RouteError('INVALID_INPUT', 'input must be an object');
  }
  if (typeof input.tenantId !== 'string' || input.tenantId.trim().length === 0) {
    throw new RouteError('INVALID_INPUT', 'tenantId is required');
  }
  if (typeof input.tableName !== 'string' || input.tableName.trim().length === 0) {
    throw new RouteError('INVALID_INPUT', 'tableName is required');
  }
  if (input.createdAt == null) {
    throw new RouteError('INVALID_INPUT', 'createdAt is required (keyed routing only)');
  }

  const createdAt = toDate(input.createdAt);
  const active = pickActivePolicy(policies);

  if (active.tenantId !== input.tenantId || active.tableName !== input.tableName) {
    throw new RouteError('NO_ACTIVE_POLICY', 'active policy does not match tenant/table');
  }

  const reached = isOnOrAfterEffective(createdAt, active.effectiveFrom);
  // 生效年月前：历史行仍按旧粒度（NONE 固定分区）落位；到达后按新粒度
  const mode: PartitionMode = reached ? active.mode : 'NONE';
  const partition = computePartition(mode, createdAt, active.effectiveFrom);

  return {
    tenantId: input.tenantId,
    tableName: input.tableName,
    mode,
    partition,
    effectiveFrom: active.effectiveFrom,
  };
}
