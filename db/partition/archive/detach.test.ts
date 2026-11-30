import { describe, expect, it } from 'vitest';

import {
  ArchiveError,
  ArchiveService,
  planArchive,
  planArchiveBatch,
  planHistoryQuery,
  type ArchiveRequest,
  type ArchiveTableNode,
  type BatchArchiveRequest,
  type DetachExecutor,
  type HistoryQueryRequest,
} from './detach.js';

const NOW = '2025-01-01T00:00:00.000Z';

class RecordingExecutor implements DetachExecutor {
  readonly calls: Array<{ parentTable: string; partition: string }> = [];
  failWith: Error | null = null;

  async detachConcurrently(parentTable: string, partition: string): Promise<void> {
    this.calls.push({ parentTable, partition });
    if (this.failWith !== null) {
      throw this.failWith;
    }
  }
}

function makeRequest(overrides: Partial<ArchiveRequest> = {}): ArchiveRequest {
  const base: ArchiveRequest = {
    requestId: 'req-1',
    tenantId: 'tenant-a',
    now: NOW,
    partition: {
      name: 'ledger_2023',
      parentTable: 'ledger',
      rangeTo: '2024-01-01T00:00:00.000Z',
      hasDefaultPartition: false,
      archived: false,
    },
    retention: [{ policyId: 'FIN-7Y', retainUntil: '2024-06-01T00:00:00.000Z' }],
    openBusiness: [],
    inboundFks: [],
    inTransaction: false,
  };
  return { ...base, ...overrides };
}

function makeNode(table: string, partitionName: string): ArchiveTableNode {
  return {
    table,
    partition: {
      name: partitionName,
      parentTable: table,
      rangeTo: '2024-01-01T00:00:00.000Z',
      hasDefaultPartition: false,
      archived: false,
    },
    retention: [{ policyId: 'FIN-7Y', retainUntil: '2024-06-01T00:00:00.000Z' }],
    openBusiness: [],
    inboundFks: [],
  };
}

function makeBatch(overrides: Partial<BatchArchiveRequest> = {}): BatchArchiveRequest {
  const base: BatchArchiveRequest = {
    requestId: 'batch-1',
    tenantId: 'tenant-a',
    now: NOW,
    inTransaction: false,
    nodes: [makeNode('ledger_line', 'ledger_line_2023'), makeNode('ledger', 'ledger_2023')],
    dependencies: [{ from: 'ledger_line', to: 'ledger', reviewed: true }],
  };
  return { ...base, ...overrides };
}

function captureSync(fn: () => unknown): ArchiveError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArchiveError);
    return error as ArchiveError;
  }
  throw new Error('expected the call to throw');
}

async function captureAsync(fn: () => Promise<unknown>): Promise<ArchiveError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArchiveError);
    return error as ArchiveError;
  }
  throw new Error('expected the call to throw');
}

describe('planArchive 保留政策闸门', () => {
  it('所有闸门通过时排出 DETACH CONCURRENTLY 步骤', () => {
    const plan = planArchive(makeRequest());
    expect(plan.alreadyArchived).toBe(false);
    expect(plan.concurrent).toBe(true);
    expect(plan.inTransaction).toBe(false);
    expect(plan.steps).toContain('DETACH_CONCURRENTLY');
    expect(plan.steps).toContain('REGISTER_ARCHIVE_LEDGER');
  });

  it('参数非法（tenantId 为空 / now 非 ISO）时报 INVALID_INPUT', () => {
    const blank = captureSync(() => planArchive(makeRequest({ tenantId: '   ' })));
    expect(blank.code).toBe('INVALID_INPUT');
    expect(blank.details['field']).toBe('tenantId');

    const badNow = captureSync(() => planArchive(makeRequest({ now: 'yesterday' })));
    expect(badNow.code).toBe('INVALID_INPUT');

    const malformed = captureSync(() => planArchive({} as unknown as ArchiveRequest));
    expect(malformed.code).toBe('INVALID_INPUT');
  });

  it('保留义务未满不得摘除', () => {
    const error = captureSync(() =>
      planArchive(makeRequest({ retention: [{ policyId: 'TAX-10Y', retainUntil: '2030-01-01T00:00:00.000Z' }] })),
    );
    expect(error.code).toBe('RETENTION_NOT_MET');
    expect(error.details['policies']).toEqual(['TAX-10Y']);
  });

  it('存在未完成业务事实不得摘除', () => {
    const error = captureSync(() =>
      planArchive(makeRequest({ openBusiness: [{ kind: 'settlement', ref: 'stl-9', blocking: true }] })),
    );
    expect(error.code).toBe('OPEN_BUSINESS_PRESENT');
    expect(error.details['refs']).toEqual(['settlement:stl-9']);
  });

  it('存在入向 FK（不可分离）不得摘除', () => {
    const error = captureSync(() =>
      planArchive(makeRequest({ inboundFks: [{ fromTable: 'invoice', column: 'ledger_id', detachable: false }] })),
    );
    expect(error.code).toBe('INBOUND_FK_PRESENT');
    expect(error.details['foreignKeys']).toEqual(['invoice.ledger_id']);
  });

  it('父表有 DEFAULT 分区时拦截 DETACH', () => {
    const request = makeRequest();
    const error = captureSync(() => planArchive({ ...request, partition: { ...request.partition, hasDefaultPartition: true } }));
    expect(error.code).toBe('DEFAULT_PARTITION_PRESENT');
  });

  it('事务块内不得执行 DETACH CONCURRENTLY', () => {
    const error = captureSync(() => planArchive(makeRequest({ inTransaction: true })));
    expect(error.code).toBe('INSIDE_TRANSACTION_BLOCK');
  });

  it('已归档分区降级为幂等空计划', () => {
    const request = makeRequest();
    const plan = planArchive({ ...request, partition: { ...request.partition, archived: true } });
    expect(plan.alreadyArchived).toBe(true);
    expect(plan.steps).toEqual([]);
    expect(plan.concurrent).toBe(false);
  });
});

describe('ArchiveService 摘除执行与幂等', () => {
  it('正常路径：执行一次 DETACH 并写入归档账本', async () => {
    const executor = new RecordingExecutor();
    const service = new ArchiveService(executor);

    const result = await service.execute(makeRequest());

    expect(result.status).toBe('DETACHED');
    expect(result.executedSteps).toContain('DETACH_CONCURRENTLY');
    expect(executor.calls).toEqual([{ parentTable: 'ledger', partition: 'ledger_2023' }]);
    expect(result.ledgerEntry.historyQueryKey).toBe('tenant+anchor');
    expect(service.detachedPartitions('tenant-a', 'ledger')).toEqual(['ledger_2023']);
    expect(service.ledgerEntry('tenant-a', 'ledger', 'ledger_2023')?.requestId).toBe('req-1');
  });

  it('重复提交同一 requestId 幂等，不重复执行摘除', async () => {
    const executor = new RecordingExecutor();
    const service = new ArchiveService(executor);

    const first = await service.execute(makeRequest());
    const second = await service.execute(makeRequest());

    expect(second).toEqual(first);
    expect(executor.calls.length).toBe(1);
  });

  it('换 requestId 重复提交同一分区时返回 ALREADY_ARCHIVED 且不重复摘除', async () => {
    const executor = new RecordingExecutor();
    const service = new ArchiveService(executor);

    await service.execute(makeRequest({ requestId: 'req-1' }));
    const again = await service.execute(makeRequest({ requestId: 'req-2' }));

    expect(again.status).toBe('ALREADY_ARCHIVED');
    expect(again.executedSteps).toEqual([]);
    expect(executor.calls.length).toBe(1);
  });

  it('参数非法 / 事务块内提交时不触碰执行器', async () => {
    const executor = new RecordingExecutor();
    const service = new ArchiveService(executor);

    const invalid = await captureAsync(() => service.execute(makeRequest({ requestId: 'req-x', tenantId: '' })));
    expect(invalid.code).toBe('INVALID_INPUT');

    const inTx = await captureAsync(() => service.execute(makeRequest({ requestId: 'req-y', inTransaction: true })));
    expect(inTx.code).toBe('INSIDE_TRANSACTION_BLOCK');

    expect(executor.calls.length).toBe(0);
  });

  it('执行器失败时包装为 EXECUTION_FAILED 且不写账本', async () => {
    const executor = new RecordingExecutor();
    executor.failWith = new Error('lock timeout');
    const service = new ArchiveService(executor);

    const error = await captureAsync(() => service.execute(makeRequest()));

    expect(error.code).toBe('EXECUTION_FAILED');
    expect(service.detachedPartitions('tenant-a', 'ledger')).toEqual([]);
  });
});

describe('planArchiveBatch 跨表依赖图评审', () => {
  it('按依赖图拓扑序串行排出，concurrent 恒为 false', () => {
    const plan = planArchiveBatch(makeBatch());
    expect(plan.order).toEqual(['ledger', 'ledger_line']);
    expect(plan.concurrent).toBe(false);
    expect(plan.reviewRequired).toBe(true);
    expect(plan.perTable.map((item) => item.partition)).toEqual(['ledger_2023', 'ledger_line_2023']);
  });

  it('参数非法（nodes 为空 / 分区父表不匹配）时报 INVALID_INPUT', () => {
    const empty = captureSync(() => planArchiveBatch(makeBatch({ nodes: [] })));
    expect(empty.code).toBe('INVALID_INPUT');

    const mismatched = captureSync(() =>
      planArchiveBatch(
        makeBatch({
          nodes: [
            {
              ...makeNode('ledger', 'ledger_2023'),
              partition: { ...makeNode('ledger', 'ledger_2023').partition, parentTable: 'other' },
            },
          ],
          dependencies: [],
        }),
      ),
    );
    expect(mismatched.code).toBe('INVALID_INPUT');
  });

  it('存在未评审依赖边或依赖环时整批拒绝', () => {
    const unreviewed = captureSync(() =>
      planArchiveBatch(makeBatch({ dependencies: [{ from: 'ledger_line', to: 'ledger', reviewed: false }] })),
    );
    expect(unreviewed.code).toBe('UNREVIEWED_DEPENDENCY');

    const cycle = captureSync(() =>
      planArchiveBatch(
        makeBatch({
          dependencies: [
            { from: 'ledger_line', to: 'ledger', reviewed: true },
            { from: 'ledger', to: 'ledger_line', reviewed: true },
          ],
        }),
      ),
    );
    expect(cycle.code).toBe('DEPENDENCY_CYCLE');
  });

  it('批量执行串行落地且重复提交幂等', async () => {
    const executor = new RecordingExecutor();
    const service = new ArchiveService(executor);

    const first = await service.executeBatch(makeBatch());
    const second = await service.executeBatch(makeBatch());

    expect(first.concurrent).toBe(false);
    expect(first.order).toEqual(['ledger', 'ledger_line']);
    expect(first.results.map((item) => item.status)).toEqual(['DETACHED', 'DETACHED']);
    expect(executor.calls.map((call) => call.partition)).toEqual(['ledger_2023', 'ledger_line_2023']);
    expect(second).toEqual(first);
    expect(executor.calls.length).toBe(2);
  });
});

describe('planHistoryQuery 归档后历史可读（tenant + 锚）', () => {
  function makeHistory(overrides: Partial<HistoryQueryRequest> = {}): HistoryQueryRequest {
    const base: HistoryQueryRequest = {
      tenantId: 'tenant-a',
      anchor: 'acct-1',
      parentTable: 'ledger',
      from: '2023-01-01T00:00:00.000Z',
      to: '2024-12-31T00:00:00.000Z',
      partitionCandidates: ['ledger_2023', 'ledger_2024'],
    };
    return { ...base, ...overrides };
  }

  it('正常路径：按 tenant+锚 裁剪分区并包含已归档分区', () => {
    const plan = planHistoryQuery(makeHistory());
    expect(plan.scanKind).toBe('partition-pruned-by-tenant-anchor');
    expect(plan.includesDetached).toBe(true);
    expect(plan.partitions).toEqual(['ledger_2023', 'ledger_2024']);
  });

  it('缺少 tenant / 缺少锚时报对应错误码', () => {
    const noTenant = captureSync(() => planHistoryQuery(makeHistory({ tenantId: '  ' })));
    expect(noTenant.code).toBe('MISSING_TENANT_KEY');

    const noAnchor = captureSync(() => planHistoryQuery(makeHistory({ anchor: '' })));
    expect(noAnchor.code).toBe('MISSING_ANCHOR');

    const badRange = captureSync(() =>
      planHistoryQuery(makeHistory({ from: '2025-01-01T00:00:00.000Z', to: '2024-01-01T00:00:00.000Z' })),
    );
    expect(badRange.code).toBe('INVALID_INPUT');
  });

  it('无键全分区扫描与空候选列表都被拦截', () => {
    const fullScan = captureSync(() => planHistoryQuery(makeHistory({ partitionCandidates: 'ALL' })));
    expect(fullScan.code).toBe('FULL_SCAN_FORBIDDEN');

    const emptyList = captureSync(() => planHistoryQuery(makeHistory({ partitionCandidates: [] })));
    expect(emptyList.code).toBe('FULL_SCAN_FORBIDDEN');
  });
});

describe('DETACH 后父表不可见但完整事实可重建', () => {
  interface LedgerRow {
    readonly tenantId: string;
    readonly anchor: string;
    readonly partition: string;
    readonly amount: number;
  }

  const rows: readonly LedgerRow[] = [
    { tenantId: 'tenant-a', anchor: 'acct-1', partition: 'ledger_2023', amount: 100 },
    { tenantId: 'tenant-a', anchor: 'acct-1', partition: 'ledger_2024', amount: 250 },
    { tenantId: 'tenant-a', anchor: 'acct-2', partition: 'ledger_2023', amount: 999 },
  ];

  it('父表只返回未摘除分区，归档分区事实仍可按 tenant+锚 取回', async () => {
    const executor = new RecordingExecutor();
    const service = new ArchiveService(executor);

    await service.execute(makeRequest({ requestId: 'req-hist' }));
    const detached = service.detachedPartitions('tenant-a', 'ledger');

    const parentView = rows.filter(
      (row) => row.tenantId === 'tenant-a' && row.anchor === 'acct-1' && !detached.includes(row.partition),
    );
    expect(parentView.map((row) => row.amount)).toEqual([250]);

    const historyPlan = planHistoryQuery({
      tenantId: 'tenant-a',
      anchor: 'acct-1',
      parentTable: 'ledger',
      from: '2023-01-01T00:00:00.000Z',
      to: '2024-12-31T00:00:00.000Z',
      partitionCandidates: ['ledger_2023', 'ledger_2024'],
    });
    const archiveView = rows.filter(
      (row) =>
        row.tenantId === historyPlan.tenantId &&
        row.anchor === historyPlan.anchor &&
        historyPlan.partitions.includes(row.partition),
    );

    const rebuilt = [...parentView, ...archiveView].map((row) => row.amount).sort((left, right) => left - right);
    expect(rebuilt).toEqual([100, 250]);
    expect(rebuilt.reduce((sum, amount) => sum + amount, 0)).toBe(350);
  });
});
