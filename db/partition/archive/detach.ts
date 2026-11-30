/**
 * M-infra / partition.archive — 分区摘除（DETACH）执行器与保留政策判定。
 *
 * 约束（验收 G1）：
 * 1. 分区不得因为“年限到”直接 DROP：必须先通过 保留义务 / 未完成业务 / 入向 FK 三道闸门。
 * 2. 跨表同期归档必须按依赖图评审，串行摘除，禁止自动并发。
 * 3. DETACH CONCURRENTLY 禁止在事务块内执行；父表存在 DEFAULT 分区时禁止摘除。
 * 4. 摘除后父表不再返回该历史，但归档账本 + 带 tenant+锚 的历史查询仍可取得完整事实；
 *    历史查询禁止无键全分区扫描。
 */

export type ArchiveErrorCode =
  | 'INVALID_INPUT'
  | 'RETENTION_NOT_MET'
  | 'OPEN_BUSINESS_PRESENT'
  | 'INBOUND_FK_PRESENT'
  | 'DEFAULT_PARTITION_PRESENT'
  | 'INSIDE_TRANSACTION_BLOCK'
  | 'DEPENDENCY_CYCLE'
  | 'UNREVIEWED_DEPENDENCY'
  | 'MISSING_TENANT_KEY'
  | 'MISSING_ANCHOR'
  | 'FULL_SCAN_FORBIDDEN'
  | 'EXECUTION_FAILED';

export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ArchiveErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ArchiveError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

/* ------------------------------------------------------------------ */
/* 领域模型                                                             */
/* ------------------------------------------------------------------ */

export interface RetentionObligation {
  readonly policyId: string;
  readonly retainUntil: string;
}

export interface OpenBusinessFact {
  readonly kind: string;
  readonly ref: string;
  readonly blocking: boolean;
}

export interface InboundForeignKey {
  readonly fromTable: string;
  readonly column: string;
  readonly detachable: boolean;
}

export interface PartitionMeta {
  readonly name: string;
  readonly parentTable: string;
  readonly rangeTo: string;
  readonly hasDefaultPartition: boolean;
  readonly archived: boolean;
}

export interface ArchiveRequest {
  readonly requestId: string;
  readonly tenantId: string;
  readonly now: string;
  readonly partition: PartitionMeta;
  readonly retention: readonly RetentionObligation[];
  readonly openBusiness: readonly OpenBusinessFact[];
  readonly inboundFks: readonly InboundForeignKey[];
  readonly inTransaction: boolean;
}

export type ArchiveStep =
  | 'VERIFY_RETENTION'
  | 'VERIFY_OPEN_BUSINESS'
  | 'VERIFY_INBOUND_FK'
  | 'VERIFY_DEFAULT_PARTITION'
  | 'VERIFY_OUTSIDE_TRANSACTION'
  | 'DETACH_CONCURRENTLY'
  | 'REGISTER_ARCHIVE_LEDGER';

export interface ArchivePlan {
  readonly requestId: string;
  readonly tenantId: string;
  readonly partition: string;
  readonly parentTable: string;
  readonly alreadyArchived: boolean;
  readonly concurrent: boolean;
  readonly inTransaction: boolean;
  readonly steps: readonly ArchiveStep[];
}

const NO_STEPS: readonly ArchiveStep[] = [];

const FULL_STEPS: readonly ArchiveStep[] = [
  'VERIFY_RETENTION',
  'VERIFY_OPEN_BUSINESS',
  'VERIFY_INBOUND_FK',
  'VERIFY_DEFAULT_PARTITION',
  'VERIFY_OUTSIDE_TRANSACTION',
  'DETACH_CONCURRENTLY',
  'REGISTER_ARCHIVE_LEDGER',
];

/* ------------------------------------------------------------------ */
/* 入参校验                                                             */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ArchiveError('INVALID_INPUT', `${field} must be an object`, { field });
  }
  return value as Record<string, unknown>;
}

function requireArray(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new ArchiveError('INVALID_INPUT', `${field} must be an array`, { field });
  }
  return value as readonly unknown[];
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ArchiveError('INVALID_INPUT', `${field} must be a non-empty string`, { field });
  }
  return value;
}

function requireIso(value: unknown, field: string): string {
  const raw = requireNonEmpty(value, field);
  if (Number.isNaN(Date.parse(raw))) {
    throw new ArchiveError('INVALID_INPUT', `${field} must be an ISO-8601 timestamp`, { field, value: raw });
  }
  return raw;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ArchiveError('INVALID_INPUT', `${field} must be a boolean`, { field });
  }
  return value;
}

function validateRetention(raw: unknown, field: string): RetentionObligation {
  const item = asRecord(raw, field);
  return {
    policyId: requireNonEmpty(item['policyId'], `${field}.policyId`),
    retainUntil: requireIso(item['retainUntil'], `${field}.retainUntil`),
  };
}

function validateOpenBusiness(raw: unknown, field: string): OpenBusinessFact {
  const item = asRecord(raw, field);
  return {
    kind: requireNonEmpty(item['kind'], `${field}.kind`),
    ref: requireNonEmpty(item['ref'], `${field}.ref`),
    blocking: requireBoolean(item['blocking'], `${field}.blocking`),
  };
}

function validateInboundFk(raw: unknown, field: string): InboundForeignKey {
  const item = asRecord(raw, field);
  return {
    fromTable: requireNonEmpty(item['fromTable'], `${field}.fromTable`),
    column: requireNonEmpty(item['column'], `${field}.column`),
    detachable: requireBoolean(item['detachable'], `${field}.detachable`),
  };
}

function validatePartition(raw: unknown, field: string): PartitionMeta {
  const item = asRecord(raw, field);
  return {
    name: requireNonEmpty(item['name'], `${field}.name`),
    parentTable: requireNonEmpty(item['parentTable'], `${field}.parentTable`),
    rangeTo: requireIso(item['rangeTo'], `${field}.rangeTo`),
    hasDefaultPartition: requireBoolean(item['hasDefaultPartition'], `${field}.hasDefaultPartition`),
    archived: requireBoolean(item['archived'], `${field}.archived`),
  };
}

function validateArchiveRequest(raw: unknown): ArchiveRequest {
  const request = asRecord(raw, 'request');
  return {
    requestId: requireNonEmpty(request['requestId'], 'requestId'),
    tenantId: requireNonEmpty(request['tenantId'], 'tenantId'),
    now: requireIso(request['now'], 'now'),
    partition: validatePartition(request['partition'], 'partition'),
    retention: requireArray(request['retention'], 'retention').map((entry, index) =>
      validateRetention(entry, `retention[${index}]`),
    ),
    openBusiness: requireArray(request['openBusiness'], 'openBusiness').map((entry, index) =>
      validateOpenBusiness(entry, `openBusiness[${index}]`),
    ),
    inboundFks: requireArray(request['inboundFks'], 'inboundFks').map((entry, index) =>
      validateInboundFk(entry, `inboundFks[${index}]`),
    ),
    inTransaction: requireBoolean(request['inTransaction'], 'inTransaction'),
  };
}

/* ------------------------------------------------------------------ */
/* 单分区摘除计划                                                        */
/* ------------------------------------------------------------------ */

export function planArchive(raw: ArchiveRequest): ArchivePlan {
  const request = validateArchiveRequest(raw);
  const partition = request.partition;

  // 幂等：已经归档过的分区不再重复过闸门 / 不再重复 DETACH。
  if (partition.archived) {
    return {
      requestId: request.requestId,
      tenantId: request.tenantId,
      partition: partition.name,
      parentTable: partition.parentTable,
      alreadyArchived: true,
      concurrent: false,
      inTransaction: false,
      steps: NO_STEPS,
    };
  }

  const nowEpoch = Date.parse(request.now);

  // 闸门 1：保留义务。
  const blockingRetention = request.retention.filter((item) => Date.parse(item.retainUntil) > nowEpoch);
  if (blockingRetention.length > 0) {
    throw new ArchiveError(
      'RETENTION_NOT_MET',
      `partition ${partition.name} is still under retention obligation`,
      { partition: partition.name, policies: blockingRetention.map((item) => item.policyId) },
    );
  }

  // 闸门 2：未完成业务。
  const blockingBusiness = request.openBusiness.filter((fact) => fact.blocking);
  if (blockingBusiness.length > 0) {
    throw new ArchiveError(
      'OPEN_BUSINESS_PRESENT',
      `partition ${partition.name} still holds unfinished business facts`,
      { partition: partition.name, refs: blockingBusiness.map((fact) => `${fact.kind}:${fact.ref}`) },
    );
  }

  // 闸门 3：入向 FK。
  const blockingFks = request.inboundFks.filter((fk) => !fk.detachable);
  if (blockingFks.length > 0) {
    throw new ArchiveError(
      'INBOUND_FK_PRESENT',
      `partition ${partition.name} is referenced by non-detachable inbound foreign keys`,
      { partition: partition.name, foreignKeys: blockingFks.map((fk) => `${fk.fromTable}.${fk.column}`) },
    );
  }

  // 有 DEFAULT 分区时不允许 DETACH。
  if (partition.hasDefaultPartition) {
    throw new ArchiveError(
      'DEFAULT_PARTITION_PRESENT',
      `detach refused while parent table ${partition.parentTable} keeps a DEFAULT partition`,
      { parentTable: partition.parentTable, partition: partition.name },
    );
  }

  // DETACH CONCURRENTLY 不能在事务块内执行。
  if (request.inTransaction) {
    throw new ArchiveError(
      'INSIDE_TRANSACTION_BLOCK',
      'DETACH CONCURRENTLY cannot run inside a transaction block',
      { partition: partition.name },
    );
  }

  return {
    requestId: request.requestId,
    tenantId: request.tenantId,
    partition: partition.name,
    parentTable: partition.parentTable,
    alreadyArchived: false,
    concurrent: true,
    inTransaction: false,
    steps: FULL_STEPS,
  };
}

/* ------------------------------------------------------------------ */
/* 跨表同期归档：依赖图评审 + 拓扑串行                                     */
/* ------------------------------------------------------------------ */

export interface ArchiveDependencyEdge {
  /** 依赖方表：from 依赖 to，因此 to 必须先摘除。 */
  readonly from: string;
  readonly to: string;
  readonly reviewed: boolean;
}

export interface ArchiveTableNode {
  readonly table: string;
  readonly partition: PartitionMeta;
  readonly retention: readonly RetentionObligation[];
  readonly openBusiness: readonly OpenBusinessFact[];
  readonly inboundFks: readonly InboundForeignKey[];
}

export interface BatchArchiveRequest {
  readonly requestId: string;
  readonly tenantId: string;
  readonly now: string;
  readonly inTransaction: boolean;
  readonly nodes: readonly ArchiveTableNode[];
  readonly dependencies: readonly ArchiveDependencyEdge[];
}

export interface BatchArchivePlan {
  readonly requestId: string;
  readonly tenantId: string;
  readonly order: readonly string[];
  readonly concurrent: false;
  readonly reviewRequired: true;
  readonly perTable: readonly ArchivePlan[];
}

function validateNode(raw: unknown, field: string): ArchiveTableNode {
  const node = asRecord(raw, field);
  const table = requireNonEmpty(node['table'], `${field}.table`);
  const partition = validatePartition(node['partition'], `${field}.partition`);
  if (partition.parentTable !== table) {
    throw new ArchiveError(
      'INVALID_INPUT',
      `${field}.partition.parentTable must equal ${table}`,
      { field, table, parentTable: partition.parentTable },
    );
  }
  return {
    table,
    partition,
    retention: requireArray(node['retention'], `${field}.retention`).map((entry, index) =>
      validateRetention(entry, `${field}.retention[${index}]`),
    ),
    openBusiness: requireArray(node['openBusiness'], `${field}.openBusiness`).map((entry, index) =>
      validateOpenBusiness(entry, `${field}.openBusiness[${index}]`),
    ),
    inboundFks: requireArray(node['inboundFks'], `${field}.inboundFks`).map((entry, index) =>
      validateInboundFk(entry, `${field}.inboundFks[${index}]`),
    ),
  };
}

function validateEdge(raw: unknown, field: string): ArchiveDependencyEdge {
  const edge = asRecord(raw, field);
  return {
    from: requireNonEmpty(edge['from'], `${field}.from`),
    to: requireNonEmpty(edge['to'], `${field}.to`),
    reviewed: requireBoolean(edge['reviewed'], `${field}.reviewed`),
  };
}

function validateBatchRequest(raw: unknown): BatchArchiveRequest {
  const request = asRecord(raw, 'batch');
  const nodes = requireArray(request['nodes'], 'nodes').map((node, index) => validateNode(node, `nodes[${index}]`));
  if (nodes.length === 0) {
    throw new ArchiveError('INVALID_INPUT', 'nodes must contain at least one table to archive', {});
  }
  return {
    requestId: requireNonEmpty(request['requestId'], 'requestId'),
    tenantId: requireNonEmpty(request['tenantId'], 'tenantId'),
    now: requireIso(request['now'], 'now'),
    inTransaction: requireBoolean(request['inTransaction'], 'inTransaction'),
    nodes,
    dependencies: requireArray(request['dependencies'], 'dependencies').map((edge, index) =>
      validateEdge(edge, `dependencies[${index}]`),
    ),
  };
}

function pushInto(map: Map<string, string[]>, key: string, value: string): void {
  const bucket = map.get(key);
  if (bucket === undefined) {
    map.set(key, [value]);
    return;
  }
  bucket.push(value);
}

export function planArchiveBatch(raw: BatchArchiveRequest): BatchArchivePlan {
  const request = validateBatchRequest(raw);

  const nodeByTable = new Map<string, ArchiveTableNode>();
  for (const node of request.nodes) {
    if (nodeByTable.has(node.table)) {
      throw new ArchiveError('INVALID_INPUT', `duplicated archive node for table ${node.table}`, { table: node.table });
    }
    nodeByTable.set(node.table, node);
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of request.nodes) {
    indegree.set(node.table, 0);
    dependents.set(node.table, []);
  }

  const seenEdges = new Set<string>();
  for (const edge of request.dependencies) {
    if (!nodeByTable.has(edge.from) || !nodeByTable.has(edge.to)) {
      throw new ArchiveError('INVALID_INPUT', 'dependency edge references an unknown table', {
        from: edge.from,
        to: edge.to,
      });
    }
    if (edge.from === edge.to) {
      throw new ArchiveError('DEPENDENCY_CYCLE', `table ${edge.from} depends on itself`, { table: edge.from });
    }
    if (!edge.reviewed) {
      throw new ArchiveError(
        'UNREVIEWED_DEPENDENCY',
        `cross-table archive dependency ${edge.from} -> ${edge.to} has not been reviewed`,
        { from: edge.from, to: edge.to },
      );
    }
    const signature = `${edge.from}->${edge.to}`;
    if (seenEdges.has(signature)) {
      continue;
    }
    seenEdges.add(signature);
    indegree.set(edge.from, (indegree.get(edge.from) ?? 0) + 1);
    pushInto(dependents, edge.to, edge.from);
  }

  const queue: string[] = request.nodes.filter((node) => (indegree.get(node.table) ?? 0) === 0).map((node) => node.table);
  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    order.push(current);
    for (const dependent of dependents.get(current) ?? []) {
      const remaining = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, remaining);
      if (remaining === 0) {
        queue.push(dependent);
      }
    }
  }

  if (order.length !== request.nodes.length) {
    throw new ArchiveError('DEPENDENCY_CYCLE', 'cross-table archive dependency graph contains a cycle', {
      resolved: order,
      unresolved: request.nodes.map((node) => node.table).filter((table) => !order.includes(table)),
    });
  }

  const perTable: ArchivePlan[] = order.map((table) => {
    const node = nodeByTable.get(table);
    if (node === undefined) {
      throw new ArchiveError('INVALID_INPUT', `missing archive node for table ${table}`, { table });
    }
    return planArchive({
      requestId: `${request.requestId}::${table}`,
      tenantId: request.tenantId,
      now: request.now,
      partition: node.partition,
      retention: node.retention,
      openBusiness: node.openBusiness,
      inboundFks: node.inboundFks,
      inTransaction: request.inTransaction,
    });
  });

  return {
    requestId: request.requestId,
    tenantId: request.tenantId,
    order,
    concurrent: false,
    reviewRequired: true,
    perTable,
  };
}

/* ------------------------------------------------------------------ */
/* 历史查询计划（tenant + 锚，禁止无键全扫描）                             */
/* ------------------------------------------------------------------ */

export interface HistoryQueryRequest {
  readonly tenantId: string;
  readonly anchor: string;
  readonly parentTable: string;
  readonly from: string;
  readonly to: string;
  readonly partitionCandidates: readonly string[] | 'ALL';
}

export interface HistoryQueryPlan {
  readonly tenantId: string;
  readonly anchor: string;
  readonly parentTable: string;
  readonly from: string;
  readonly to: string;
  readonly partitions: readonly string[];
  readonly includesDetached: true;
  readonly scanKind: 'partition-pruned-by-tenant-anchor';
}

function requireTenantKey(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ArchiveError('MISSING_TENANT_KEY', 'history reads after archive must carry tenantId', {});
  }
  return value;
}

function requireAnchor(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ArchiveError('MISSING_ANCHOR', 'history reads after archive must carry the business anchor', {});
  }
  return value;
}

export function planHistoryQuery(raw: HistoryQueryRequest): HistoryQueryPlan {
  const request = asRecord(raw, 'historyQuery');
  const tenantId = requireTenantKey(request['tenantId']);
  const anchor = requireAnchor(request['anchor']);
  const parentTable = requireNonEmpty(request['parentTable'], 'parentTable');
  const from = requireIso(request['from'], 'from');
  const to = requireIso(request['to'], 'to');
  if (Date.parse(from) > Date.parse(to)) {
    throw new ArchiveError('INVALID_INPUT', 'from must not be later than to', { from, to });
  }

  const candidates = request['partitionCandidates'];
  if (candidates === 'ALL') {
    throw new ArchiveError(
      'FULL_SCAN_FORBIDDEN',
      'history query must pin tenant + anchor on concrete partitions, full partition scan is forbidden',
      { tenantId, anchor, parentTable },
    );
  }

  const list = requireArray(candidates, 'partitionCandidates');
  if (list.length === 0) {
    throw new ArchiveError(
      'FULL_SCAN_FORBIDDEN',
      'history query must carry at least one tenant+anchor scoped partition',
      { tenantId, anchor, parentTable },
    );
  }

  const partitions = list.map((entry, index) => requireNonEmpty(entry, `partitionCandidates[${index}]`));

  return {
    tenantId,
    anchor,
    parentTable,
    from,
    to,
    partitions,
    includesDetached: true,
    scanKind: 'partition-pruned-by-tenant-anchor',
  };
}

/* ------------------------------------------------------------------ */
/* 执行器 + 归档账本                                                     */
/* ------------------------------------------------------------------ */

export interface DetachExecutor {
  detachConcurrently(parentTable: string, partition: string): Promise<void>;
}

export interface ArchiveLedgerEntry {
  readonly tenantId: string;
  readonly parentTable: string;
  readonly partition: string;
  readonly detachedAt: string;
  readonly requestId: string;
  readonly historyQueryKey: 'tenant+anchor';
}

export interface ArchiveResult {
  readonly requestId: string;
  readonly tenantId: string;
  readonly partition: string;
  readonly status: 'DETACHED' | 'ALREADY_ARCHIVED';
  readonly executedSteps: readonly ArchiveStep[];
  readonly ledgerEntry: ArchiveLedgerEntry;
}

export interface BatchArchiveResult {
  readonly requestId: string;
  readonly tenantId: string;
  readonly concurrent: false;
  readonly order: readonly string[];
  readonly results: readonly ArchiveResult[];
}

function ledgerKey(tenantId: string, parentTable: string, partition: string): string {
  return `${tenantId}::${parentTable}::${partition}`;
}

export class ArchiveService {
  private readonly executor: DetachExecutor;
  private readonly ledger = new Map<string, ArchiveLedgerEntry>();
  private readonly byRequest = new Map<string, ArchiveResult>();
  private readonly byBatch = new Map<string, BatchArchiveResult>();

  constructor(executor: DetachExecutor) {
    this.executor = executor;
  }

  async execute(raw: ArchiveRequest): Promise<ArchiveResult> {
    const request = validateArchiveRequest(raw);
    const plan = planArchive(request);

    const cached = this.byRequest.get(request.requestId);
    if (cached !== undefined) {
      return cached;
    }

    const key = ledgerKey(request.tenantId, request.partition.parentTable, request.partition.name);
    const known = this.ledger.get(key);
    if (plan.alreadyArchived || known !== undefined) {
      const entry = known ?? this.record(request);
      const result: ArchiveResult = {
        requestId: request.requestId,
        tenantId: request.tenantId,
        partition: request.partition.name,
        status: 'ALREADY_ARCHIVED',
        executedSteps: NO_STEPS,
        ledgerEntry: entry,
      };
      this.byRequest.set(request.requestId, result);
      return result;
    }

    try {
      await this.executor.detachConcurrently(request.partition.parentTable, request.partition.name);
    } catch (error) {
      throw new ArchiveError(
        'EXECUTION_FAILED',
        `DETACH CONCURRENTLY failed for partition ${request.partition.name}`,
        {
          partition: request.partition.name,
          cause: error instanceof Error ? error.message : String(error),
        },
      );
    }

    const entry = this.record(request);
    const result: ArchiveResult = {
      requestId: request.requestId,
      tenantId: request.tenantId,
      partition: request.partition.name,
      status: 'DETACHED',
      executedSteps: plan.steps,
      ledgerEntry: entry,
    };
    this.byRequest.set(request.requestId, result);
    return result;
  }

  async executeBatch(raw: BatchArchiveRequest): Promise<BatchArchiveResult> {
    const request = validateBatchRequest(raw);
    const plan = planArchiveBatch(request);

    const cached = this.byBatch.get(request.requestId);
    if (cached !== undefined) {
      return cached;
    }

    const results: ArchiveResult[] = [];
    // 串行：跨表同期归档按依赖图拓扑序逐表摘除，绝不并发。
    for (const table of plan.order) {
      const node = request.nodes.find((item) => item.table === table);
      if (node === undefined) {
        throw new ArchiveError('INVALID_INPUT', `missing archive node for table ${table}`, { table });
      }
      const result = await this.execute({
        requestId: `${request.requestId}::${table}`,
        tenantId: request.tenantId,
        now: request.now,
        partition: node.partition,
        retention: node.retention,
        openBusiness: node.openBusiness,
        inboundFks: node.inboundFks,
        inTransaction: request.inTransaction,
      });
      results.push(result);
    }

    const batchResult: BatchArchiveResult = {
      requestId: request.requestId,
      tenantId: request.tenantId,
      concurrent: false,
      order: plan.order,
      results,
    };
    this.byBatch.set(request.requestId, batchResult);
    return batchResult;
  }

  detachedPartitions(tenantId: string, parentTable: string): readonly string[] {
    const partitions: string[] = [];
    for (const entry of this.ledger.values()) {
      if (entry.tenantId === tenantId && entry.parentTable === parentTable) {
        partitions.push(entry.partition);
      }
    }
    return partitions.sort();
  }

  ledgerEntry(tenantId: string, parentTable: string, partition: string): ArchiveLedgerEntry | undefined {
    return this.ledger.get(ledgerKey(tenantId, parentTable, partition));
  }

  private record(request: ArchiveRequest): ArchiveLedgerEntry {
    const entry: ArchiveLedgerEntry = {
      tenantId: request.tenantId,
      parentTable: request.partition.parentTable,
      partition: request.partition.name,
      detachedAt: request.now,
      requestId: request.requestId,
      historyQueryKey: 'tenant+anchor',
    };
    this.ledger.set(ledgerKey(request.tenantId, request.partition.parentTable, request.partition.name), entry);
    return entry;
  }
}
