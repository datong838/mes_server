import { describe, expect, it } from 'vitest';

import {
  ImportPreviewErrorCode,
  ImportPreviewService,
  createImportPreviewHandler,
  createInMemoryImportPreviewRepo,
  validateImportPreviewRequest,
  type ImportPreviewRequest,
  type StagingBatchRecord,
} from './import.preview.handler.js';

function makeBatch(overrides?: Partial<StagingBatchRecord>): StagingBatchRecord {
  return {
    batchId: 'batch-001',
    targetEntity: 'material',
    status: 'parsed',
    totalRows: 3,
    header: ['Code', 'Name', 'Spec', 'Unknown Col'],
    sampleRows: [
      { Code: 'M-1', Name: '螺丝', Spec: 'M3', 'Unknown Col': 'x' },
      { Code: 'M-2', Name: '螺母', Spec: 'M4', 'Unknown Col': 'y' },
      { Code: 'M-3', Name: '垫片', Spec: 'M5', 'Unknown Col': 'z' },
    ],
    rowErrors: [{ rowNumber: 2, errors: ['spec invalid'] }],
    ...overrides,
  };
}

function makeService(seed?: StagingBatchRecord[]): ImportPreviewService {
  const repo = createInMemoryImportPreviewRepo({ batches: seed ?? [makeBatch()] });
  let seq = 0;
  return new ImportPreviewService({
    repo,
    newId: () => `id-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
}

describe('import.preview handler', () => {
  it('正常路径：返回预览行、列映射与错误统计', async () => {
    const handler = createImportPreviewHandler({ service: makeService() });
    const req: ImportPreviewRequest = {
      batchId: 'batch-001',
      targetEntity: 'material',
      limit: 2,
    };
    const resp = await handler(req);

    expect(resp.ok).toBe(true);
    expect(resp.data).toBeDefined();
    const data = resp.data!;
    expect(data.batchId).toBe('batch-001');
    expect(data.totalRows).toBe(3);
    expect(data.rows).toHaveLength(2);
    expect(data.rows[0]?.rowNumber).toBe(1);
    expect(data.rows[1]?.errors).toEqual(['spec invalid']);
    expect(data.errorRowCount).toBe(1);
    expect(data.columns[0]).toEqual({ source: 'Code', target: 'code', confidence: 1 });
    expect(data.columns[3]).toEqual({ source: 'Unknown Col', target: null, confidence: 0 });
    expect(data.cached).toBe(false);
    expect(data.generatedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('参数非法：batchId 缺失 / limit 越界 / 批次不存在', async () => {
    const handler = createImportPreviewHandler({ service: makeService() });

    const missingBatch = await handler({
      batchId: '   ',
      targetEntity: 'material',
    });
    expect(missingBatch.ok).toBe(false);
    expect(missingBatch.error?.code).toBe(ImportPreviewErrorCode.INVALID_ARGUMENT);

    const badLimit = await handler({
      batchId: 'batch-001',
      targetEntity: 'material',
      limit: 0,
    });
    expect(badLimit.ok).toBe(false);
    expect(badLimit.error?.code).toBe(ImportPreviewErrorCode.INVALID_ARGUMENT);

    const notFound = await handler({
      batchId: 'batch-404',
      targetEntity: 'material',
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.error?.code).toBe(ImportPreviewErrorCode.NOT_FOUND);

    expect(() =>
      validateImportPreviewRequest({ batchId: 'b', targetEntity: 'material', limit: 999 }),
    ).toThrowError(/limit must be an integer/);
  });

  it('重复提交：相同 idempotencyKey 命中缓存且结果一致', async () => {
    const service = makeService();
    const handler = createImportPreviewHandler({ service });
    const req: ImportPreviewRequest = {
      batchId: 'batch-001',
      targetEntity: 'material',
      limit: 3,
      idempotencyKey: 'idem-1',
    };

    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.data?.cached).toBe(false);
    expect(second.data?.cached).toBe(true);
    expect(second.data?.rows).toEqual(first.data?.rows);
    expect(second.data?.columns).toEqual(first.data?.columns);
    expect(second.data?.generatedAt).toBe(first.data?.generatedAt);
  });

  it('目标实体不匹配返回 CONFLICT', async () => {
    const handler = createImportPreviewHandler({ service: makeService() });
    const resp = await handler({ batchId: 'batch-001', targetEntity: 'supplier' });
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe(ImportPreviewErrorCode.CONFLICT);
  });
});
