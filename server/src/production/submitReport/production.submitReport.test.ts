import { describe, it, expect, beforeEach } from 'vitest';
import {
  handleSubmitReport,
  InMemoryReportRepo,
  validateRequest,
  type HandlerDeps,
  type SubmitReportRequest,
} from './production.submitReport.handler.js';

function baseRequest(overrides: Partial<SubmitReportRequest> = {}): SubmitReportRequest {
  return {
    reportNo: 'RPT-2024-0001',
    workOrderNo: 'WO-1001',
    operationCode: 'OP-10',
    quantity: 100,
    goodQuantity: 98,
    operatorId: 'EMP-007',
    reportedAt: '2024-05-01T08:30:00.000Z',
    ...overrides,
  };
}

describe('production.submitReport', () => {
  let deps: HandlerDeps;

  beforeEach(() => {
    deps = {
      repo: new InMemoryReportRepo(),
      now: () => new Date('2024-05-01T09:00:00.000Z'),
    };
  });

  it('正常路径：首次提交成功并返回 submitted', async () => {
    const res = await handleSubmitReport(baseRequest(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.status).toBe('submitted');
    expect(res.value.idempotentHit).toBe(false);
    expect(res.value.reportNo).toBe('RPT-2024-0001');
    expect(res.value.recordId.startsWith('rpt_')).toBe(true);
    expect(res.value.idempotencyFingerprint).toHaveLength(64);
  });

  it('参数非法：缺少必填字段返回 MISSING_FIELD', async () => {
    const res = await handleSubmitReport(
      { ...baseRequest(), reportNo: '' },
      deps,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('MISSING_FIELD');
    expect(res.error.details?.['field']).toBe('reportNo');
  });

  it('参数非法：goodQuantity 超出范围返回 OUT_OF_RANGE', async () => {
    const res = await handleSubmitReport(
      baseRequest({ quantity: 10, goodQuantity: 11 }),
      deps,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('OUT_OF_RANGE');
  });

  it('参数非法：reportedAt 非 ISO8601 返回 INVALID_TIMESTAMP', async () => {
    const res = await handleSubmitReport(
      baseRequest({ reportedAt: '2024/05/01 08:30' }),
      deps,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_TIMESTAMP');
  });

  it('重复提交（幂等）：相同 payload 返回 duplicate 且不新增记录', async () => {
    const first = await handleSubmitReport(baseRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handleSubmitReport(baseRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.status).toBe('duplicate');
    expect(second.value.idempotentHit).toBe(true);
    expect(second.value.recordId).toBe(first.value.recordId);
    expect(second.value.idempotencyFingerprint).toBe(first.value.idempotencyFingerprint);
  });

  it('重复提交（幂等键冲突）：同 key 不同 payload 返回 CONFLICT_IDEMPOTENCY', async () => {
    const first = await handleSubmitReport(
      baseRequest({ idempotencyKey: 'idem-abc' }),
      deps,
    );
    expect(first.ok).toBe(true);

    const second = await handleSubmitReport(
      baseRequest({ idempotencyKey: 'idem-abc', quantity: 200, goodQuantity: 200 }),
      deps,
    );
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('CONFLICT_IDEMPOTENCY');
  });

  it('validateRequest：非对象入参返回 INVALID_ARGUMENT', () => {
    const res = validateRequest(null);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });
});
