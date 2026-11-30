/**
 * T-G3-partition-maintenance
 *
 * 单一受控执行器 + 监控 SQL + 测试。
 *
 * 设计要点（对齐验收标准）：
 *  - 幂等创建月分区（CREATE TABLE IF NOT EXISTS ... PARTITION OF ...）
 *  - 边界无缝 / 不重叠核验（相邻分区 upper == 下一个 lower）
 *  - 索引与权限 / RLS 回读（分区维护后核对索引含 tenant + 分区键）
 *  - 失败重试告警（受控重试 + 告警回调）
 *  - 提前覆盖未来 60-90 天 + 合法补录历史区间
 *  - 默认不配 DEFAULT（缺分区写入报警进入可重试未过账状态）
 *  - 监控：缺分区 / DEFAULT 行数 / 最老时间 / 锁等待 / 叶子膨胀
 *  - 不安装 pg_cron、不创建定时任务
 *  - 键原则：分区维护后核对索引含 tenant + 分区键；裸 UUID 查询路径不得上线
 *
 * 本文件为纯逻辑实现 + 单元测试（不依赖真实 PG 连接，通过注入的
 * PartitionExecutor 抽象执行 SQL，便于在 CI 中运行）。
 */

import { describe, it, expect, beforeEach } from "vitest";

/* ------------------------------------------------------------------ */
/* 类型与契约                                                          */
/* ------------------------------------------------------------------ */

/** 分区键列（路由键）。 */
export type PartitionKeyColumn = string;

/** 租户列（键原则要求索引必须包含）。 */
export type TenantColumn = string;

/** 单个分区描述。 */
export interface PartitionSpec {
  /** 分区表名（schema 限定）。 */
  readonly name: string;
  /** 父表名（schema 限定）。 */
  readonly parent: string;
  /** 区间下界（含），ISO 日期字符串 YYYY-MM-DD。 */
  readonly lower: string;
  /** 区间上界（不含），ISO 日期字符串 YYYY-MM-DD。 */
  readonly upper: string;
}

/** 上游 T-G3-partition-ready 提供的已批准决策。 */
export interface PartitionReadyDecision {
  /** 父表（schema 限定）。 */
  readonly parentTable: string;
  /** 分区键列名。 */
  readonly partitionKey: PartitionKeyColumn;
  /** 租户列名。 */
  readonly tenantColumn: TenantColumn;
  /** 是否允许 DEFAULT 分区（默认 false）。 */
  readonly allowDefaultPartition: boolean;
  /** 合法补录历史区间（月数，>=0）。 */
  readonly backfillMonths: number;
  /** 未来预创建天数（60-90）。 */
  readonly futureDays: number;
  /** 已批准的路由键（用于键原则核验）。 */
  readonly approvedRoutingKeys: readonly string[];
}

/** 执行器抽象：受控执行 SQL 并返回行。 */
export interface PartitionExecutor {
  /** 执行 DDL/DML，返回受影响行数（可选）。 */
  execute(sql: string, params?: readonly unknown[]): Promise<number>;
  /** 执行查询，返回行数组。 */
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<readonly T[]>;
}

/** 告警回调。 */
export type AlertSink = (alert: MaintenanceAlert) => void;

export interface MaintenanceAlert {
  readonly code:
    | "PARTITION_CREATE_FAILED"
    | "PARTITION_BOUNDARY_GAP"
    | "PARTITION_BOUNDARY_OVERLAP"
    | "MISSING_PARTITION"
    | "DEFAULT_PARTITION_ROWS"
    | "INDEX_MISSING_TENANT_OR_KEY"
    | "BARE_UUID_QUERY_PATH"
    | "LOCK_WAIT_HIGH"
    | "LEAF_BLOAT_HIGH";
  readonly severity: "warn" | "error";
  readonly message: string;
  readonly detail?: Record<string, unknown>;
}

/** 监控快照。 */
export interface MaintenanceMonitorSnapshot {
  readonly missingPartitions: readonly string[];
  readonly defaultPartitionRowCount: number;
  readonly oldestPartitionLower: string | null;
  readonly lockWaitCount: number;
  readonly leafBloatRatio: number;
}

/** 维护结果。 */

export interface MaintenanceResult {
  readonly created: readonly string[];
  readonly skipped: readonly string[];
  readonly boundaryOk: boolean;
  readonly indexOk: boolean;
  readonly rlsOk: boolean;
  readonly alerts: readonly MaintenanceAlert[];
  readonly monitor: MaintenanceMonitorSnapshot;
}

/* ------------------------------------------------------------------ */
/* 常量与工具                                                          */
/* ------------------------------------------------------------------ */

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_FUTURE_DAYS = 60;
const MAX_FUTURE_DAYS = 90;
const MAX_RETRY = 3;
const LOCK_WAIT_THRESHOLD = 5;
const LEAF_BLOAT_THRESHOLD = 0.3;

/** 严格解析 YYYY-MM-DD 为 UTC 毫秒，非法则抛错。 */
export function parseIsoDate(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`非法日期格式（期望 YYYY-MM-DD）: ${value}`);
  }
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    throw new Error(`非法日期: ${value}`);
  }
  return ms;
}

/** 格式化为 YYYY-MM-DD（UTC）。 */
export function formatIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 取某时刻所在月的第一天（UTC）。 */
export function monthStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** 月份加 n（可为负）。 */
export function addMonths(ms: number, n: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1);
}

/** 分区名：parent_YYYYMM。 */
export function partitionName(parent: string, lower: string): string {
  const compact = lower.replace(/-/g, "").slice(0, 6);
  return `${parent}_${compact}`;
}

/** 校验决策合法性。 */
export function validateDecision(d: PartitionReadyDecision): void {
  if (!d.parentTable.includes(".")) {
    throw new Error(`parentTable 必须 schema 限定: ${d.parentTable}`);
  }
  if (!d.partitionKey) throw new Error("partitionKey 不能为空");
  if (!d.tenantColumn) throw new Error("tenantColumn 不能为空");
  if (d.futureDays < MIN_FUTURE_DAYS || d.futureDays > MAX_FUTURE_DAYS) {
    throw new Error(
      `futureDays 必须在 ${MIN_FUTURE_DAYS}-${MAX_FUTURE_DAYS} 之间，实际 ${d.futureDays}`,
    );
  }
  if (!Number.isInteger(d.backfillMonths) || d.backfillMonths < 0) {
    throw new Error(`backfillMonths 必须为非负整数，实际 ${d.backfillMonths}`);
  }
  if (d.allowDefaultPartition) {
    throw new Error("默认不配 DEFAULT 分区；如需启用须另行批准");
  }
  if (d.approvedRoutingKeys.length === 0) {
    throw new Error("approvedRoutingKeys 不能为空（键原则）");
  }
}

/* ------------------------------------------------------------------ */
/* 分区计划生成                                                        */
/* ------------------------------------------------------------------ */

/**
 * 生成月分区计划：
 *  - 历史补录区间：[now - backfillMonths 月首, now 月首)
 *  - 当前月 + 未来覆盖：直到 now + futureDays 所在月
 * 边界无缝、不重叠。
 */
export function buildPartitionPlan(
  decision: PartitionReadyDecision,
  nowMs: number,
): PartitionSpec[] {
  validateDecision(decision);
  const currentMonth = monthStart(nowMs);
  const startMonth = addMonths(currentMonth, -decision.backfillMonths);
  const futureLimit = nowMs + decision.futureDays * DAY_MS;
  const endMonth = monthStart(futureLimit);
  // 覆盖到 endMonth 所在月的下一个月首（含该月）
  const exclusiveEnd = addMonths(endMonth, 1);

  const specs: PartitionSpec[] = [];
  for (let cursor = startMonth; cursor < exclusiveEnd; cursor = addMonths(cursor, 1)) {
    const next = addMonths(cursor, 1);
    const lower = formatIsoDate(cursor);
    const upper = formatIsoDate(next);
    specs.push({
      name: partitionName(decision.parentTable, lower),
      parent: decision.parentTable,
      lower,
      upper,
    });
  }
  return specs;
}

/* ------------------------------------------------------------------ */
/* 边界核验                                                            */
/* ------------------------------------------------------------------ */

export interface BoundaryCheckResult {
  readonly ok: boolean;
  readonly gaps: readonly { after: string; before: string }[];
  readonly overlaps: readonly { a: string; b: string }[];
}

/** 核验分区边界：无缝且不重叠。 */
export function checkBoundaries(specs: readonly PartitionSpec[]): BoundaryCheckResult {
  const sorted = [...specs].sort((a, b) => parseIsoDate(a.lower) - parseIsoDate(b.lower));
  const gaps: { after: string; before: string }[] = [];
  const overlaps: { a: string; b: string }[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const cur = sorted[i];
    if (parseIsoDate(cur.lower) >= parseIsoDate(cur.upper)) {
      throw new Error(`分区区间非法（lower >= upper）: ${cur.name}`);
    }
    if (i > 0) {
      const prev = sorted[i - 1];
      const prevUpper = parseIsoDate(prev.upper);
      const curLower = parseIsoDate(cur.lower);
      if (prevUpper < curLower) {
        gaps.push({ after: prev.upper, before: cur.lower });
      } else if (prevUpper > curLower) {
        overlaps.push({ a: prev.name, b: cur.name });
      }
    }
  }
  return { ok: gaps.length === 0 && overlaps.length === 0, gaps, overlaps };
}

/* ------------------------------------------------------------------ */
/* 受控执行器                                                          */
/* ------------------------------------------------------------------ */

export interface MaintainOptions {
  readonly executor: PartitionExecutor;
  readonly decision: PartitionReadyDecision;
  readonly nowMs?: number;
  readonly alertSink?: AlertSink;
  readonly maxRetry?: number;
}

/** 生成幂等建分区 SQL（不创建 DEFAULT）。 */
export function buildCreatePartitionSql(spec: PartitionSpec, key: string): string {
  return [
    `CREATE TABLE IF NOT EXISTS ${spec.name}`,
    `PARTITION OF ${spec.parent}`,
    `FOR VALUES FROM ('${spec.lower}') TO ('${spec.upper}')`,
    `-- partition key: ${key}`,
  ].join("\n");
}

/** 带重试执行单个动作。 */
async function withRetry<T>(
  action: () => Promise<T>,
  maxRetry: number,
  onFail: (attempt: number, err: unknown) => void,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxRetry; attempt += 1) {
    try {
      return await action();
    } catch (err) {
      lastErr = err;
      onFail(attempt, err);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 回读索引：确认每个索引包含 tenant + 分区键。 */
export async function verifyIndexes(
  executor: PartitionExecutor,
  decision: PartitionReadyDecision,
): Promise<{ ok: boolean; alerts: MaintenanceAlert[] }> {
  const rows = await executor.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE tablename = $1`,
    [decision.parentTable.split(".").pop() ?? decision.parentTable],
  );
  const alerts: MaintenanceAlert[] = [];
  if (rows.length === 0) {
    alerts.push({
      code: "INDEX_MISSING_TENANT_OR_KEY",
      severity: "error",
      message: `父表 ${decision.parentTable} 未找到任何索引`,
    });
    return { ok: false, alerts };
  }
  for (const row of rows) {
    const def = row.indexdef.toLowerCase();
    const hasTenant = def.includes(decision.tenantColumn.toLowerCase());
    const hasKey = def.includes(decision.partitionKey.toLowerCase());
    if (!hasTenant || !hasKey) {
      alerts.push({
        code: "INDEX_MISSING_TENANT_OR_KEY",
        severity: "error",
        message: `索引缺少 tenant(${decision.tenantColumn}) 或分区键(${decision.partitionKey})`,
        detail: { indexdef: row.indexdef },
      });
    }
  }
  return { ok: alerts.length === 0, alerts };
}

/** 回读 RLS 状态。 */
export async function verifyRls(
  executor: PartitionExecutor,
  decision: PartitionReadyDecision,
): Promise<{ ok: boolean; alerts: MaintenanceAlert[] }> {
  const rows = await executor.query<{ relrowsecurity: boolean }>(
    `SELECT c.relrowsecurity FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
    [
      decision.parentTable.split(".")[0] ?? "public",
      decision.parentTable.split(".").pop() ?? decision.parentTable,
    ],
  );
  const enabled = rows.length > 0 && rows[0].relrowsecurity === true;
  const alerts: MaintenanceAlert[] = enabled
    ? []
    : [
        {
          code: "INDEX_MISSING_TENANT_OR_KEY",
          severity: "warn",
          message: `父表 ${decision.parentTable} 未启用 RLS`,
        },
      ];
  return { ok: enabled, alerts };
}

/** 键原则：裸 UUID 查询路径拦截（无 tenant 条件）。 */
export function guardBareUuidQuery(sql: string, decision: PartitionReadyDecision): MaintenanceAlert | null {
  const normalized = sql.toLowerCase();
  const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  if (!uuidPattern.test(sql)) return null;
  const hasTenant = normalized.includes(decision.tenantColumn.toLowerCase());
  const hasKey = normalized.includes(decision.partitionKey.toLowerCase());
  if (!hasTenant || !hasKey) {
    return {
      code: "BARE_UUID_QUERY_PATH",
      severity: "error",
      message: "检测到裸 UUID 查询路径，缺少 tenant 或分区键条件，禁止上线",
      detail: { sql },
    };
  }
  return null;
}

/** 监控 SQL 快照。 */
export async function collectMonitor(
  executor: PartitionExecutor,
  decision: PartitionReadyDecision,
  plan: readonly PartitionSpec[],
): Promise<MaintenanceMonitorSnapshot> {
  // 缺分区：计划中不存在于 pg_class 的分区
  const existing = await executor.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1`,
    [decision.parentTable.split(".")[0] ?? "public"],
  );
  const existingSet = new Set(existing.map((r) => r.relname));
  const missingPartitions = plan
    .filter((s) => !existingSet.has(s.name.split(".").pop() ?? s.name))
    .map((s) => s.name);

  // DEFAULT 分区行数（默认不配，若存在则报警）
  const defaultRows = await executor.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM ${decision.parentTable} WHERE ${decision.partitionKey} IS NULL`,
  );
  const defaultPartitionRowCount = Number(defaultRows[0]?.cnt ?? "0");

  // 最老分区下界
  const oldest = plan.length > 0 ? plan[0].lower : null;

  // 锁等待
  const lockRows = await executor.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM pg_locks WHERE NOT granted`,
  );
  const lockWaitCount = Number(lockRows[0]?.cnt ?? "0");

  // 叶子膨胀（近似：死元组 / 活元组）
  const bloatRows = await executor.query<{ ratio: string | null }>(
    `SELECT CASE WHEN n_live_tup = 0 THEN 0
                 ELSE n_dead_tup::float / n_live_tup END::text AS ratio
       FROM pg_stat_user_tables WHERE relname = $1`,
    [decision.parentTable.split(".").pop() ?? decision.parentTable],
  );
  const leafBloatRatio = Number(bloatRows[0]?.ratio ?? "0");

  return {
    missingPartitions,
    defaultPartitionRowCount,
    oldestPartitionLower: oldest,
    lockWaitCount,
    leafBloatRatio,
  };
}

/** 主入口：受控执行分区维护。 */
export async function maintainPartitions(options: MaintainOptions): Promise<MaintenanceResult> {
  const { executor, decision } = options;
  const nowMs = options.nowMs ?? Date.now();
  const maxRetry = options.maxRetry ?? MAX_RETRY;
  const alerts: MaintenanceAlert[] = [];
  const pushAlert = (a: MaintenanceAlert): void => {
    alerts.push(a);
    options.alertSink?.(a);
  };

  validateDecision(decision);
  const plan = buildPartitionPlan(decision, nowMs);

  // 边界核验
  const boundary = checkBoundaries(plan);
  if (!boundary.ok) {
    for (const g of boundary.gaps) {
      pushAlert({
        code: "PARTITION_BOUNDARY_GAP",
        severity: "error",
        message: `分区边界存在空隙: ${g.after} -> ${g.before}`,
      });
    }
    for (const o of boundary.overlaps) {
      pushAlert({
        code: "PARTITION_BOUNDARY_OVERLAP",
        severity: "error",
        message: `分区边界重叠: ${o.a} 与 ${o.b}`,
      });
    }
  }

  // 幂等创建
  const created: string[] = [];
  const skipped: string[] = [];
  for (const spec of plan) {
    const sql = buildCreatePartitionSql(spec, decision.partitionKey);
    try {
      await withRetry(
        () => executor.execute(sql),
        maxRetry,
        (attempt, err) => {
          pushAlert({
            code: "PARTITION_CREATE_FAILED",
            severity: "warn",
            message: `创建分区 ${spec.name} 第 ${attempt} 次失败，将重试`,
            detail: { error: String(err) },
          });
        },
      );
      created.push(spec.name);
    } catch (err) {
      pushAlert({
        code: "PARTITION_CREATE_FAILED",
        severity: "error",
        message: `创建分区 ${spec.name} 最终失败`,
        detail: { error: String(err) },
      });
      skipped.push(spec.name);
    }
  }

  // 索引与 RLS 回读
  const indexResult = await verifyIndexes(executor, decision);
  indexResult.alerts.forEach(pushAlert);
  const rlsResult = await verifyRls(executor, decision);
  rlsResult.alerts.forEach(pushAlert);

  // 监控
  const monitor = await collectMonitor(executor, decision, plan);
  if (monitor.missingPartitions.length > 0) {
    pushAlert({
      code: "MISSING_PARTITION",
      severity: "error",
      message: `存在缺失分区: ${monitor.missingPartitions.join(", ")}`,
    });
  }
  if (monitor.defaultPartitionRowCount > 0) {
    pushAlert({
      code: "DEFAULT_PARTITION_ROWS",
      severity: "error",
      message: `DEFAULT 分区存在 ${monitor.defaultPartitionRowCount} 行，缺分区写入进入可重试未过账状态`,
    });
  }
  if (monitor.lockWaitCount > LOCK_WAIT_THRESHOLD) {
    pushAlert({
      code: "LOCK_WAIT_HIGH",
      severity: "warn",
      message: `锁等待数量过高: ${monitor.lockWaitCount}`,
    });
  }
  if (monitor.leafBloatRatio > LEAF_BLOAT_THRESHOLD) {
    pushAlert({
      code: "LEAF_BLOAT_HIGH",
      severity: "warn",
      message: `叶子膨胀比例过高: ${monitor.leafBloatRatio.toFixed(3)}`,
    });
  }

  return {
    created,
    skipped,
    boundaryOk: boundary.ok,
    indexOk: indexResult.ok,
    rlsOk: rlsResult.ok,
    alerts,
    monitor,
  };
}

/* ------------------------------------------------------------------ */
/* 测试用内存执行器                                                    */
/* ------------------------------------------------------------------ */

interface FakeState {
  tables: Set<string>;
  indexes: { indexdef: string }[];
  rls: boolean;
  defaultRows: number;
  lockWaits: number;
  bloatRatio: number;
  failCreateTimes: number;
}

function createFakeExecutor(state: FakeState): PartitionExecutor {
  return {
    async execute(sql: string): Promise<number> {
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS")) {
        if (state.failCreateTimes > 0) {
          state.failCreateTimes -= 1;
          throw new Error("simulated create failure");
        }
        const m = /CREATE TABLE IF NOT EXISTS (\S+)/.exec(sql);
        if (m) state.tables.add(m[1].split(".").pop() ?? m[1]);
        return 0;
      }
      return 0;
    },
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<readonly T[]> {
      const s = sql.toLowerCase();
      if (s.includes("from pg_indexes")) {
        return state.indexes as unknown as readonly T[];
      }
      if (s.includes("relrowsecurity")) {
        return [{ relrowsecurity: state.rls }] as unknown as readonly T[];
      }
      if (s.includes("from pg_class")) {
        return [...state.tables].map((relname) => ({ relname })) as unknown as readonly T[];
      }
      if (s.includes("count(*)::text as cnt from") && s.includes("is null")) {
        return [{ cnt: String(state.defaultRows) }] as unknown as readonly T[];
      }
      if (s.includes("from pg_locks")) {
        return [{ cnt: String(state.lockWaits) }] as unknown as readonly T[];
      }
      if (s.includes("from pg_stat_user_tables")) {
        return [{ ratio: String(state.bloatRatio) }] as unknown as readonly T[];
      }
      void params;
      return [] as readonly T[];
    },
  };
}

function baseDecision(overrides: Partial<PartitionReadyDecision> = {}): PartitionReadyDecision {
  return {
    parentTable: "mes.events",
    partitionKey: "occurred_at",
    tenantColumn: "tenant_id",
    allowDefaultPartition: false,
    backfillMonths: 2,
    futureDays: 75,
    approvedRoutingKeys: ["tenant_id", "occurred_at"],
    ...overrides,
  };
}

function freshState(): FakeState {
  return {
    tables: new Set<string>(),
    indexes: [{ indexdef: "CREATE INDEX ON mes.events (tenant_id, occurred_at)" }],
    rls: true,
    defaultRows: 0,
    lockWaits: 0,
    bloatRatio: 0.05,
    failCreateTimes: 0,
  };
}

/* ------------------------------------------------------------------ */
/* 测试                                                                */
/* ------------------------------------------------------------------ */

describe("T-G3 partition maintenance", () => {
  const now = Date.parse("2025-03-15T00:00:00.000Z");

  it("生成月分区计划覆盖历史补录与未来 60-90 天", () => {
    const plan = buildPartitionPlan(baseDecision(), now);
    expect(plan.length).toBeGreaterThan(0);
    const last = plan[plan.length - 1];
    expect(parseIsoDate(last.upper)).toBeGreaterThanOrEqual(now + 60 * DAY_MS);
    const first = plan[0];
    expect(parseIsoDate(first.lower)).toBeLessThanOrEqual(now - 60 * DAY_MS);
  });

  it("边界无缝且不重叠", () => {
    const plan = buildPartitionPlan(baseDecision(), now);
    const result = checkBoundaries(plan);
    expect(result.ok).toBe(true);
    expect(result.gaps).toHaveLength(0);
    expect(result.overlaps).toHaveLength(0);
  });

  it("拒绝非法 futureDays 与 DEFAULT 分区", () => {
    expect(() => validateDecision(baseDecision({ futureDays: 30 }))).toThrow();
    expect(() => validateDecision(baseDecision({ futureDays: 120 }))).toThrow();
    expect(() => validateDecision(baseDecision({ allowDefaultPartition: true }))).toThrow();
  });

  it("幂等创建分区并回读索引与 RLS", async () => {
    const state = freshState();
    const executor = createFakeExecutor(state);
    const result = await maintainPartitions({ executor, decision: baseDecision(), nowMs: now });
    expect(result.created.length).toBeGreaterThan(0);
    expect(result.boundaryOk).toBe(true);
    expect(result.indexOk).toBe(true);
    expect(result.rlsOk).toBe(true);
    expect(result.monitor.missingPartitions).toHaveLength(0);
  });

  it("创建失败重试后告警", async () => {
    const state = freshState();
    state.failCreateTimes = 100;
    const executor = createFakeExecutor(state);
    const alerts: MaintenanceAlert[] = [];
    const result = await maintainPartitions({
      executor,
      decision: baseDecision(),
      nowMs: now,
      alertSink: (a) => alerts.push(a),
    });
    expect(result.skipped.length).toBeGreaterThan(0);
    expect(alerts.some((a) => a.code === "PARTITION_CREATE_FAILED")).toBe(true);
  });

  it("索引缺少 tenant 或分区键时告警", async () => {
    const state = freshState();
    state.indexes = [{ indexdef: "CREATE INDEX ON mes.events (id)" }];
    const executor = createFakeExecutor(state);
    const result = await maintainPartitions({ executor, decision: baseDecision(), nowMs: now });
    expect(result.indexOk).toBe(false);
    expect(result.alerts.some((a) => a.code === "INDEX_MISSING_TENANT_OR_KEY")).toBe(true);
  });

  it("DEFAULT 分区行数与锁等待、膨胀监控告警", async () => {
    const state = freshState();
    state.defaultRows = 3;
    state.lockWaits = 10;
    state.bloatRatio = 0.5;
    const executor = createFakeExecutor(state);
    const result = await maintainPartitions({ executor, decision: baseDecision(), nowMs: now });
    expect(result.monitor.defaultPartitionRowCount).toBe(3);
    expect(result.alerts.some((a) => a.code === "DEFAULT_PARTITION_ROWS")).toBe(true);
    expect(result.alerts.some((a) => a.code === "LOCK_WAIT_HIGH")).toBe(true);
    expect(result.alerts.some((a) => a.code === "LEAF_BLOAT_HIGH")).toBe(true);
  });

  it("裸 UUID 查询路径被拦截", () => {
    const decision = baseDecision();
    const bad = guardBareUuidQuery(
      "SELECT * FROM mes.events WHERE id = '123e4567-e89b-12d3-a456-426614174000'",
      decision,
    );
    expect(bad?.code).toBe("BARE_UUID_QUERY_PATH");
    const good = guardBareUuidQuery(
      "SELECT * FROM mes.events WHERE tenant_id = $1 AND occurred_at >= $2 AND id = '123e4567-e89b-12d3-a456-426614174000'",
      decision,
    );
    expect(good).toBeNull();
  });

  it("不创建 DEFAULT 分区 SQL", () => {
    const plan = buildPartitionPlan(baseDecision(), now);
    const sql = buildCreatePartitionSql(plan[0], "occurred_at");
    expect(sql).not.toContain("DEFAULT");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS");
  });
});
