import { describe, expect, it, beforeEach } from 'vitest';
import {
  submitResult,
  SubmitResultError,
  type InspectionRepo,
  type SubmitResultRecord,
  type SubmitResultDeps,
} from './inspection.submitResult.handler.js';

class InMemoryRepo implements InspectionRepo {
  public readonly inspections = new Set<string>(['insp-1']);
  public readonly items = new Set<string>(['insp-1::item-1']);
  public readonly rows: SubmitResultRecord[] = [];
  public insertCalls = 0;

  async inspectionExists(inspectionId: string): Promise<boolean> {
    return this.inspections.has(inspectionId);
  }

  async itemExists(inspectionId: string, itemId: string): Promise<boolean> {
    return this.items.has(`${inspectionId}::${itemId}`);
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<SubmitResultRecord | null> {
    return this.rows.find((r) => r.idempotencyKey === idempotencyKey) ?? null;
  }

  async insertResult(record: SubmitResultRecord): Promise<SubmitResultRecord> {
    this.insertCalls += 1;
    this.rows.push(record);
    return record;
  }
}

function makeDeps(repo: InspectionRepo): SubmitResultDeps {
  let seq = 0;
  return {
    repo,
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => `res-${++seq}` },
  };
}

const validPayload = {
  inspectionId: 'insp-1',
  itemId: 'item-1',
  status: 'PASS' as const,
  measuredValue: 12.5,
  remark: 'ok',
  operatorId: 'op-1',
  idempotencyKey: 'idem-1',
};

describe('inspection.submitResult', () => {
  let repo: InMemoryRepo;
  let deps: SubmitResultDeps;

  beforeEach(() => {
    repo = new InMemoryRepo();
    deps = makeDeps(repo);
  });

  it('正常路径：提交检验结果成功', async () => {
    const res = await submitResult(validPayload, deps);
    expect(res.code).toBe('OK');
    expect(res.idempotentReplay).toBe(false);
    expect(res.data.resultId).toBe('res-1');
    expect(res.data.status).toBe('PASS');
    expect(res.data.measuredValue).toBe(12.5);
    expect(res.data.submittedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(repo.insertCalls).toBe(1);
  });

  it('参数非法：缺少必填字段或状态非法', async () => {
    await expect(submitResult({ ...validPayload, inspectionId: '' }, deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(submitResult({ ...validPayload, status: 'UNKNOWN' }, deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(submitResult({ ...validPayload, measuredValue: Number.NaN }, deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(submitResult(null, deps)).rejects.toBeInstanceOf(SubmitResultError);
    expect(repo.insertCalls).toBe(0);
  });

  it('重复提交：相同幂等键返回原记录且不重复写入', async () => {
    const first = await submitResult(validPayload, deps);
    const second = await submitResult(validPayload, deps);
    expect(second.idempotentReplay).toBe(true);
    expect(second.data.resultId).toBe(first.data.resultId);
    expect(repo.insertCalls).toBe(1);
  });

  it('重复提交：相同幂等键但载荷不同则冲突', async () => {
    await submitResult(validPayload, deps);
    await expect(submitResult({ ...validPayload, status: 'FAIL' }, deps)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(repo.insertCalls).toBe(1);
  });

  it('业务校验：检验单或检验项不存在', async () => {
    await expect(submitResult({ ...validPayload, inspectionId: 'missing' }, deps)).rejects.toMatchObject({
      code: 'INSPECTION_NOT_FOUND',
    });
    await expect(submitResult({ ...validPayload, itemId: 'missing' }, deps)).rejects.toMatchObject({
      code: 'ITEM_NOT_FOUND',
    });
    expect(repo.insertCalls).toBe(0);
  });
});
