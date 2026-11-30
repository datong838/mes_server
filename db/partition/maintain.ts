/**
 * T-G3-partition-maintenance
 *
 * Controlled partition maintenance executor for the MES cloud database.
 *
 * Design notes:
 *  - Single controlled executor (`runPartitionMaintenance`) performs all DDL
 *    through an injected `DbClient`; no pg_cron / scheduled jobs are installed.
 *  - Monthly partitions are created idempotently (CREATE TABLE IF NOT EXISTS ...
 *    PARTITION OF ...). Boundaries are verified to be seamless and non-overlapping.
 *  - Future coverage is pre-created (default 90 days, clamped to 60..90).
 *  - Historical backfill ranges are validated and created only when explicitly
 *    requested and legal (aligned to month starts, ordered, non-overlapping).
 *  - DEFAULT partition is NOT configured by default. Missing-partition writes are
 *    classified as retryable / unposted so the caller can alarm and retry.
 *  - After maintenance, index coverage is read back and every index must include
 *    the tenant column AND the partition key. Bare-UUID query paths are blocked
 *    (the hard key-guard is enforced by T-G3-key-guard; this module fails closed
 *    when coverage cannot be proven).
 *  - Monitoring SQL is provided for missing partitions, DEFAULT row counts,
 *    oldest timestamp, lock waits and leaf bloat.
 */

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface PartitionSpec {
  /** Parent (partitioned) table name. */
  table: string;
  /** Partition key column (e.g. "created_at"). */
  partitionKey: string;
  /** Tenant column that must be present in every index (e.g. "tenant_id"). */
  tenantColumn: string;
  /** Range partition strategy; only monthly is supported. */
  strategy: "monthly";
}

export interface MaintenanceRequest {
  spec: PartitionSpec;
  /** Reference "now"; defaults to new Date(). */
  now?: Date;
  /** Days of future coverage to pre-create. Clamped to [60, 90]. Default 90. */
  futureDays?: number;
  /** Optional historical backfill ranges (legal backfill only). */
  backfill?: ReadonlyArray<BackfillRange>;
  /** Explicitly opt in to creating a DEFAULT partition. Default false. */
  allowDefaultPartition?: boolean;
  /** Max attempts per DDL statement (retry on transient failures). Default 3. */
  maxAttempts?: number;
  /** Base retry delay in ms (exponential backoff). Default 200. */
  retryBaseDelayMs?: number;
}

export interface BackfillRange {
  /** Inclusive month start. */
  start: Date;
  /** Exclusive month start (start of the month after the last covered month). */
  end: Date;
}

export interface PartitionPlanEntry {
  name: string;
  /** Inclusive lower bound. */
  start: Date;
  /** Exclusive upper bound. */
  end: Date;
  /** True when the partition already existed before this run. */
  existed: boolean;
  /** True when this run issued a CREATE for the partition. */
  created: boolean;
  /** True when the entry came from the backfill request. */
  backfill: boolean;
}

export interface IndexCoverage {
  indexName: string;
  /** Columns reported by the catalog for this index, in order. */
  columns: string[];
  /** True when the index contains the tenant column. */
  hasTenant: boolean;
  /** True when the index contains the partition key column. */
  hasPartitionKey: boolean;
  /** True when both tenant and partition key are present. */
  compliant: boolean;
}

export interface MaintenanceReport {
  table: string;
  partitionKey: string;
  tenantColumn: string;
  /** Reference time used for planning. */
  now: Date;
  /** Planned/created partitions for this run. */
  partitions: PartitionPlanEntry[];
  /** Index coverage read back from the catalog. */
  indexCoverage: IndexCoverage[];
  /** True when every index is compliant (tenant + partition key). */
  keyGuardSatisfied: boolean;
  /** True when a DEFAULT partition exists after the run. */
  defaultPartitionPresent: boolean;
  /** Monitoring snapshot (best-effort; null when the query failed). */
  monitoring: {
    missingPartitions: number | null;
    defaultPartitionRows: number | null;
    oldestRowAt: Date | null;
    lockWaits: number | null;
    leafBloatRatio: number | null;
  };
  /** Non-fatal warnings collected during the run. */
  warnings: string[];
  /** Number of DDL statements executed (including retries). */
  statementsExecuted: number;
}

export type MaintenanceErrorCode =
  | "INVALID_IDENTIFIER"
  | "INVALID_REQUEST"
  | "INVALID_RANGE"
  | "RANGE_OVERLAP"
  | "RANGE_GAP"
  | "RANGE_NOT_MONTH_ALIGNED"
  | "BACKFILL_NOT_LEGAL"
  | "DDL_FAILED"
  | "DDL_RETRY_EXHAUSTED"
  | "INDEX_COVERAGE_FAILED"
  | "KEY_GUARD_VIOLATION"
  | "DEFAULT_PARTITION_NOT_ALLOWED"
  | "MONITORING_FAILED";

export class MaintenanceError extends Error {
  readonly code: MaintenanceErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: MaintenanceErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MaintenanceError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class MissingPartitionError extends MaintenanceError {
  readonly table: string;
  readonly attemptedAt: Date;

  constructor(table: string, attemptedAt: Date, details?: Record<string, unknown>) {
    super(
      "DDL_FAILED",
      `No partition found for table "${table}" at ${attemptedAt.toISOString()}; write is retryable and must remain unposted`,
      details,
    );
    this.name = "MissingPartitionError";
    this.table = table;
    this.attemptedAt = attemptedAt;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class KeyGuardViolationError extends MaintenanceError {
  readonly table: string;
  readonly offendingIndexes: string[];

  constructor(table: string, offendingIndexes: string[], details?: Record<string, unknown>) {
    super(
      "KEY_GUARD_VIOLATION",
      `Index coverage for table "${table}" is missing tenant and/or partition key on: ${offendingIndexes.join(", ") || "(none reported)"}`,
      details,
    );
    this.name = "KeyGuardViolationError";
    this.table = table;
    this.offendingIndexes = offendingIndexes;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface QueryResult {
  rows: ReadonlyArray<Record<string, unknown>>;
  rowCount: number;
}

export interface DbClient {
  query(sql: string, params?: ReadonlyArray<unknown>): Promise<QueryResult>;
}

export interface MaintenanceDeps {
  db: DbClient;
  /** Optional clock injection for deterministic tests. */
  now?: () => Date;
  /** Optional sleep injection for deterministic retry tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional logger for warnings/alarms. */
  logger?: (level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => void;
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const MIN_FUTURE_DAYS = 60;
const MAX_FUTURE_DAYS = 90;
const DEFAULT_FUTURE_DAYS = 90;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;

/* -------------------------------------------------------------------------- */
/* Identifier / date helpers                                                  */
/* -------------------------------------------------------------------------- */

export function assertIdentifier(value: string, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new MaintenanceError("INVALID_IDENTIFIER", `${field} must be a non-empty string`, { field });
  }
  if (!IDENTIFIER_RE.test(value)) {
    throw new MaintenanceError(
      "INVALID_IDENTIFIER",
      `${field} "${value}" is not a safe SQL identifier (expected /^[a-z_][a-z0-9_]{0,62}$/)`,
      { field, value },
    );
  }
  return value;
}

export function monthStart(d: Date): Date {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) {
    throw new MaintenanceError("INVALID_RANGE", "monthStart received an invalid Date");
  }
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0));
}

export function addMonths(d: Date, n: number): Date {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) {
    throw new MaintenanceError("INVALID_RANGE", "addMonths received an invalid Date");
  }
  if (!Number.isInteger(n)) {
    throw new MaintenanceError("INVALID_RANGE", `addMonths expects an integer month delta, got ${String(n)}`);
  }
  const base = monthStart(d);
  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + n, 1, 0, 0, 0, 0));
}

export function partitionName(table: string, monthStartDate: Date): string {
  const safeTable = assertIdentifier(table, "table");
  const ms = monthStart(monthStartDate);
  const y = ms.getUTCFullYear();
  const m = String(ms.getUTCMonth() + 1).padStart(2, "0");
  return `${safeTable}_p${y}${m}`;
}

/* -------------------------------------------------------------------------- */
/* Range planning & verification                                              */
/* -------------------------------------------------------------------------- */

export function buildMonthlyRanges(
  from: Date,
  toExclusive: Date,
): Array<{ start: Date; end: Date }> {
  const start = monthStart(from);
  const end = monthStart(toExclusive);
  if (start.getTime() >= end.getTime()) {
    throw new MaintenanceError(
      "INVALID_RANGE",
      `buildMonthlyRanges requires from < toExclusive (got ${start.toISOString()} >= ${end.toISOString()})`,
    );
  }
  const ranges: Array<{ start: Date; end: Date }> = [];
  let cursor = start;
  // Hard cap to avoid runaway loops on absurd inputs.
  let guard = 0;
  while (cursor.getTime() < end.getTime()) {
    if (guard++ > 1200) {
      throw new MaintenanceError("INVALID_RANGE", "buildMonthlyRanges exceeded 100 years of months");
    }
    const next = addMonths(cursor, 1);
    ranges.push({ start: cursor, end: next });
    cursor = next;
  }
  return ranges;
}

export function verifyBoundaries(ranges: ReadonlyArray<{ start: Date; end: Date }>): void {
  if (ranges.length === 0) {
    return;
  }
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (!(r.start instanceof Date) || !(r.end instanceof Date)) {
      throw new MaintenanceError("INVALID_RANGE", `range[${i}] has non-Date bounds`);
    }
    if (Number.isNaN(r.start.getTime()) || Number.isNaN(r.end.getTime())) {
      throw new MaintenanceError("INVALID_RANGE", `range[${i}] has invalid Date bounds`);
    }
    if (r.start.getTime() >= r.end.getTime()) {
      throw new MaintenanceError(
        "INVALID_RANGE",
        `range[${i}] start must be strictly before end (${r.start.toISOString()} >= ${r.end.toISOString()})`,
      );
    }
    if (r.start.getTime() !== monthStart(r.start).getTime()) {
      throw new MaintenanceError(
        "RANGE_NOT_MONTH_ALIGNED",
        `range[${i}] start ${r.start.toISOString()} is not a month start`,
      );
    }
    if (r.end.getTime() !== monthStart(r.end).getTime()) {
      throw new MaintenanceError(
        "RANGE_NOT_MONTH_ALIGNED",
        `range[${i}] end ${r.end.toISOString()} is not a month start`,
      );
    }
  }
  const sorted = [...ranges].sort((a, b) => a.start.getTime() - b.start.getTime());
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (cur.start.getTime() < prev.end.getTime()) {
      throw new MaintenanceError(
        "RANGE_OVERLAP",
        `ranges overlap: [${prev.start.toISOString()}, ${prev.end.toISOString()}) and [${cur.start.toISOString()}, ${cur.end.toISOString()})`,
      );
    }
    if (cur.start.getTime() > prev.end.getTime()) {
      throw new MaintenanceError(
        "RANGE_GAP",
        `ranges have a gap between ${prev.end.toISOString()} and ${cur.start.toISOString()}`,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* SQL builders                                                               */
/* -------------------------------------------------------------------------- */

function sqlLiteralDate(d: Date): string {
  const ms = monthStart(d);
  const y = ms.getUTCFullYear();
  const m = String(ms.getUTCMonth() + 1).padStart(2, "0");
  return `'${y}-${m}-01 00:00:00+00'`;
}

export function buildCreatePartitionSql(
  spec: PartitionSpec,
  range: { start: Date; end: Date },
): string {
  const table = assertIdentifier(spec.table, "table");
  const partitionKey = assertIdentifier(spec.partitionKey, "partitionKey");
  const name = assertIdentifier(partitionName(table, range.start), "partitionName");
  if (range.start.getTime() >= range.end.getTime()) {
    throw new MaintenanceError("INVALID_RANGE", "buildCreatePartitionSql requires start < end");
  }
  return (
    `CREATE TABLE IF NOT EXISTS ${name} ` +
    `PARTITION OF ${table} ` +
    `FOR VALUES FROM (${sqlLiteralDate(range.start)}) TO (${sqlLiteralDate(range.end)})`
  );
}

export function buildPartitionExistsSql(table: string, name: string): string {
  const safeTable = assertIdentifier(table, "table");
  const safeName = assertIdentifier(name, "partitionName");
  return (
    `SELECT 1 AS present FROM pg_inherits i ` +
    `JOIN pg_class c ON c.oid = i.inhrelid ` +
    `JOIN pg_class p ON p.oid = i.inhparent ` +
    `WHERE p.relname = '${safeTable}' AND c.relname = '${safeName}' LIMIT 1`
  );
}

export function buildIndexCoverageSql(table: string): string {
  const safeTable = assertIdentifier(table, "table");
  return (
    `SELECT ic.relname AS index_name, ` +
    `array_agg(a.attname ORDER BY k.ord) AS columns ` +
    `FROM pg_index ix ` +
    `JOIN pg_class ic ON ic.oid = ix.indexrelid ` +
    `JOIN pg_class tc ON tc.oid = ix.indrelid ` +
    `JOIN pg_namespace n ON n.oid = tc.relnamespace ` +
    `JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE ` +
    `JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = k.attnum ` +
    `WHERE tc.relname = '${safeTable}' AND n.nspname = current_schema() ` +
    `GROUP BY ic.relname ORDER BY ic.relname`
  );
}

export function buildDefaultPartitionSql(table: string): string {
  const safeTable = assertIdentifier(table, "table");
  const name = assertIdentifier(`${safeTable}_default`, "partitionName");
  return `CREATE TABLE IF NOT EXISTS ${name} PARTITION OF ${safeTable} DEFAULT`;
}

/* -------------------------------------------------------------------------- */
/* Monitoring SQL                                                             */
/* -------------------------------------------------------------------------- */

function buildMissingPartitionSql(table: string): string {
  const safeTable = assertIdentifier(table, "table");
  return (
    `SELECT count(*)::int AS missing FROM pg_partition_tree('${safeTable}') t ` +
    `WHERE t.isleaf AND t.relid IS NULL`
  );
}

function buildDefaultRowsSql(table: string): string {
  const safeTable = assertIdentifier(table, "table");
  const name = assertIdentifier(`${safeTable}_default`, "partitionName");
  return `SELECT count(*)::int AS rows FROM ${name}`;
}

function buildOldestRowSql(table: string, partitionKey: string): string {
  const safeTable = assertIdentifier(table, "table");
  const safeKey = assertIdentifier(partitionKey, "partitionKey");
  return `SELECT min(${safeKey}) AS oldest FROM ${safeTable}`;
}

function buildLockWaitsSql(): string {
  return (
    `SELECT count(*)::int AS waits FROM pg_locks l ` +
    `JOIN pg_stat_activity a ON a.pid = l.pid ` +
    `WHERE NOT l.granted AND a.wait_event_type = 'Lock'`
  );
}

function buildLeafBloatSql(table: string): string {
  const safeTable = assertIdentifier(table, "table");
  return (
    `SELECT CASE WHEN sum(pg_relation_size(t.relid)) = 0 THEN 0 ` +
    `ELSE sum(pg_relation_size(t.relid) - pg_relation_size(t.relid, 'main'))::float8 ` +
    `/ sum(pg_relation_size(t.relid)) END AS ratio ` +
    `FROM pg_partition_tree('${safeTable}') t WHERE t.isleaf`
  );
}

/* -------------------------------------------------------------------------- */
/* Failure classification                                                     */
/* -------------------------------------------------------------------------- */

export function classifyWriteFailure(
  error: unknown,
): { retryable: boolean; unposted: boolean; reason: string } {
  const message = error instanceof Error ? error.message : String(error);
  const code = extractPgCode(error);

  // 23514 = check_violation, 23P01 = exclusion_violation: partition routing failures.
  if (code === "23514" || code === "23P01" || /no partition of relation/i.test(message)) {
    return { retryable: true, unposted: true, reason: "missing_partition" };
  }
  if (code === "40001" || code === "40P01") {
    return { retryable: true, unposted: true, reason: "serialization_or_deadlock" };
  }
  if (code === "53300" || code === "57P03" || code === "08006" || code === "08003") {
    return { retryable: true, unposted: true, reason: "connection_unavailable" };
  }
  if (code === "23505") {
    return { retryable: false, unposted: false, reason: "unique_violation" };
  }
  if (code === "42501") {
    return { retryable: false, unposted: false, reason: "permission_denied" };
  }
  return { retryable: false, unposted: false, reason: "unclassified" };
}

function extractPgCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null) {
    const maybe = (error as { code?: unknown }).code;
    if (typeof maybe === "string") {
      return maybe;
    }
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Executor                                                                   */
/* -------------------------------------------------------------------------- */

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampFutureDays(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_FUTURE_DAYS;
  }
  if (!Number.isFinite(value)) {
    throw new MaintenanceError("INVALID_REQUEST", `futureDays must be finite, got ${String(value)}`);
  }
  const rounded = Math.floor(value);
  return Math.min(MAX_FUTURE_DAYS, Math.max(MIN_FUTURE_DAYS, rounded));
}

function normalizeBackfill(
  backfill: ReadonlyArray<BackfillRange> | undefined,
  now: Date,
): Array<{ start: Date; end: Date }> {
  if (!backfill || backfill.length === 0) {
    return [];
  }
  const normalized = backfill.map((r, i) => {
    if (!(r.start instanceof Date) || !(r.end instanceof Date)) {
      throw new MaintenanceError("INVALID_RANGE", `backfill[${i}] must have Date start/end`);
    }
    const start = monthStart(r.start);
    const end = monthStart(r.end);
    if (start.getTime() >= end.getTime()) {
      throw new MaintenanceError("INVALID_RANGE", `backfill[${i}] start must be before end`);
    }
    // Legal backfill: strictly in the past relative to the current month.
    if (end.getTime() > monthStart(now).getTime()) {
      throw new MaintenanceError(
        "BACKFILL_NOT_LEGAL",
        `backfill[${i}] end ${end.toISOString()} must not extend into the current or future month`,
      );
    }
    return { start, end };
  });
  // Expand to monthly ranges and verify seamless/non-overlapping.
  const expanded: Array<{ start: Date; end: Date }> = [];
  for (const r of normalized) {
    expanded.push(...buildMonthlyRanges(r.start, r.end));
  }
  verifyBoundaries(expanded);
  return expanded;
}

async function executeWithRetry(
  deps: MaintenanceDeps,
  sql: string,
  maxAttempts: number,
  retryBaseDelayMs: number,
  counter: { statements: number },
): Promise<QueryResult> {
  const sleep = deps.sleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    counter.statements++;
    try {
      return await deps.db.query(sql);
    } catch (err) {
      lastError = err;
      const cls = classifyWriteFailure(err);
      if (!cls.retryable || attempt === maxAttempts) {
        break;
      }
      const delay = retryBaseDelayMs * Math.pow(2, attempt - 1);
      deps.logger?.("warn", "partition DDL retry", {
        attempt,
        delay,
        reason: cls.reason,
        sql,
      });
      await sleep(delay);
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new MaintenanceError("DDL_RETRY_EXHAUSTED", `partition DDL failed after ${maxAttempts} attempt(s): ${message}`, {
    sql,
  });
}

async function readIndexCoverage(
  deps: MaintenanceDeps,
  spec: PartitionSpec,
): Promise<IndexCoverage[]> {
  const result = await deps.db.query(buildIndexCoverageSql(spec.table));
  const coverage: IndexCoverage[] = [];
  for (const row of result.rows) {
    const indexName = typeof row.index_name === "string" ? row.index_name : "";
    const rawCols = row.columns;
    const columns: string[] = Array.isArray(rawCols)
      ? rawCols.filter((c): c is string => typeof c === "string")
      : [];
    const hasTenant = columns.includes(spec.tenantColumn);
    const hasPartitionKey = columns.includes(spec.partitionKey);
    coverage.push({
      indexName,
      columns,
      hasTenant,
      hasPartitionKey,
      compliant: hasTenant && hasPartitionKey,
    });
  }
  return coverage;
}

async function readMonitoring(
  deps: MaintenanceDeps,
  spec: PartitionSpec,
  warnings: string[],
): Promise<MaintenanceReport["monitoring"]> {
  const monitoring: MaintenanceReport["monitoring"] = {
    missingPartitions: null,
    defaultPartitionRows: null,
    oldestRowAt: null,
    lockWaits: null,
    leafBloatRatio: null,
  };

  const safe = async <T>(label: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`monitoring ${label} failed: ${message}`);
      deps.logger?.("warn", "partition monitoring query failed", { label, message });
      return null;
    }
  };

  const missing = await safe("missingPartitions", async () => {
    const r = await deps.db.query(buildMissingPartitionSql(spec.table));
    const v = r.rows[0]?.missing;
    return typeof v === "number" ? v : Number(v ?? 0);
  });
  monitoring.missingPartitions = missing;

  const defaultRows = await safe("defaultPartitionRows", async () => {
    const r = await deps.db.query(buildDefaultRowsSql(spec.table));
    const v = r.rows[0]?.rows;
    return typeof v === "number" ? v : Number(v ?? 0);
  });
  monitoring.defaultPartitionRows = defaultRows;

  const oldest = await safe("oldestRowAt", async () => {
    const r = await deps.db.query(buildOldestRowSql(spec.table, spec.partitionKey));
    const v = r.rows[0]?.oldest;
    if (v instanceof Date) {
      return v;
    }
    if (typeof v === "string") {
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
  });
  monitoring.oldestRowAt = oldest;

  const waits = await safe("lockWaits", async () => {
    const r = await deps.db.query(buildLockWaitsSql());
    const v = r.rows[0]?.waits;
    return typeof v === "number" ? v : Number(v ?? 0);
  });
  monitoring.lockWaits = waits;

  const bloat = await safe("leafBloatRatio", async () => {
    const r = await deps.db.query(buildLeafBloatSql(spec.table));
    const v = r.rows[0]?.ratio;
    return typeof v === "number" ? v : Number(v ?? 0);
  });
  monitoring.leafBloatRatio = bloat;

  return monitoring;
}

export async function runPartitionMaintenance(
  deps: MaintenanceDeps,
  request: MaintenanceRequest,
): Promise<MaintenanceReport> {
  if (!deps || typeof deps.db?.query !== "function") {
    throw new MaintenanceError("INVALID_REQUEST", "MaintenanceDeps.db with query() is required");
  }
  const spec = request.spec;
  if (!spec || spec.strategy !== "monthly") {
    throw new MaintenanceError("INVALID_REQUEST", "only monthly partition strategy is supported");
  }
  const table = assertIdentifier(spec.table, "table");
  const partitionKey = assertIdentifier(spec.partitionKey, "partitionKey");
  const tenantColumn = assertIdentifier(spec.tenantColumn, "tenantColumn");
  if (partitionKey === tenantColumn) {
    throw new MaintenanceError("INVALID_REQUEST", "partitionKey and tenantColumn must differ");
  }

  const now = request.now ?? deps.now?.() ?? new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new MaintenanceError("INVALID_REQUEST", "now must be a valid Date");
  }

  const futureDays = clampFutureDays(request.futureDays);
  const maxAttempts = Math.max(1, Math.floor(request.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const retryBaseDelayMs = Math.max(0, request.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const counter = { statements: 0 };
  const warnings: string[] = [];

  // Plan: current month .. current month + futureDays (rounded up to month end).
  const currentMonth = monthStart(now);
  const futureEnd = monthStart(new Date(now.getTime() + futureDays * 24 * 60 * 60 * 1000));
  const futureEndExclusive = addMonths(futureEnd, 1);
  const futureRanges = buildMonthlyRanges(currentMonth, futureEndExclusive);

  const backfillRanges = normalizeBackfill(request.backfill, now);

  // Combine and verify seamless/non-overlapping across the whole plan.
  const allRanges = [...backfillRanges, ...futureRanges];
  verifyBoundaries(allRanges);

  const partitions: PartitionPlanEntry[] = [];

  for (const range of allRanges) {
    const name = partitionName(table, range.start);
    const isBackfill = backfillRanges.some(
      (b) => b.start.getTime() === range.start.getTime() && b.end.getTime() === range.end.getTime(),
    );

    const existsResult = await deps.db.query(buildPartitionExistsSql(table, name));
    const existed = existsResult.rowCount > 0;

    let created = false;
    if (!existed) {
      const sql = buildCreatePartitionSql(
        { table, partitionKey, tenantColumn, strategy: "monthly" },
        range,
      );
      await executeWithRetry(deps, sql, maxAttempts, retryBaseDelayMs, counter);
      created = true;
    }

    partitions.push({ name, start: range.start, end: range.end, existed, created, backfill: isBackfill });
  }

  // DEFAULT partition: never configured unless explicitly allowed.
  let defaultPartitionPresent = false;
  if (request.allowDefaultPartition === true) {
    const sql = buildDefaultPartitionSql(table);
    await executeWithRetry(deps, sql, maxAttempts, retryBaseDelayMs, counter);
    defaultPartitionPresent = true;
  } else {
    const defaultName = `${table}_default`;
    const existsResult = await deps.db.query(buildPartitionExistsSql(table, defaultName));
    defaultPartitionPresent = existsResult.rowCount > 0;
    if (defaultPartitionPresent) {
      warnings.push(
        `DEFAULT partition "${defaultName}" already exists; missing-partition writes will be absorbed and must be alarmed`,
      );
    }
  }

  // Index coverage read-back + key guard.
  let indexCoverage: IndexCoverage[] = [];
  try {
    indexCoverage = await readIndexCoverage(deps, { table, partitionKey, tenantColumn, strategy: "monthly" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new MaintenanceError("INDEX_COVERAGE_FAILED", `failed to read index coverage: ${message}`, { table });
  }

  const offending = indexCoverage.filter((c) => !c.compliant).map((c) => c.indexName);
  const keyGuardSatisfied = offending.length === 0;
  if (!keyGuardSatisfied) {
    deps.logger?.("error", "key guard violation", { table, offending });
    throw new KeyGuardViolationError(table, offending, { table, partitionKey, tenantColumn });
  }

  const monitoring = await readMonitoring(
    deps,
    { table, partitionKey, tenantColumn, strategy: "monthly" },
    warnings,
  );

  if (monitoring.missingPartitions !== null && monitoring.missingPartitions > 0) {
    warnings.push(`monitoring reports ${monitoring.missingPartitions} missing partition(s)`);
  }
  if (monitoring.defaultPartitionRows !== null && monitoring.defaultPartitionRows > 0) {
    warnings.push(
      `DEFAULT partition holds ${monitoring.defaultPartitionRows} row(s); writes are retryable and must remain unposted`,
    );
  }

  deps.logger?.("info", "partition maintenance completed", {
    table,
    created: partitions.filter((p) => p.created).length,
    existed: partitions.filter((p) => p.existed).length,
    statements: counter.statements,
  });

  return {
    table,
    partitionKey,
    tenantColumn,
    now,
    partitions,
    indexCoverage,
    keyGuardSatisfied,
    defaultPartitionPresent,
    monitoring,
    warnings,
    statementsExecuted: counter.statements,
  };
}
