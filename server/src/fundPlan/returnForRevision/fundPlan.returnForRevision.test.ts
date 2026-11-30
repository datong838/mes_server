import { describe, expect, it } from 'vitest';
import {
  createFundPlanHandler,
  isFundPlanError,
  type FundPlanRecord,
  type FundPlanRepo,
  type IdempotencyStore,
  type ReturnForRevisionResponse,
} from './fundPlan.returnForRevision.handler.js';

function makeRepo(initial: FundPlanRecord[]): FundPlanRepo {
  const store = new Map<string, FundPlanRecord>(initial.map((p) => [p.id, { ...p }]));
  return {
    async findById(id: string): Promise<FundPlanRecord | null> {
      const found = store.get(id);
      return found === undefined ? null : { ...found };
    },
    async updateStatus(id, expectedRevision, next): Promise<FundPlanRecord | null> {
      const current = store.get(id);
      if (current === undefined) return null;
      if (current.revision !== expectedRevision) return null;
      const updated: FundPlanRecord = {
        ...current,
        status: next.status,
        revision: next.revision,
        updatedAt: next.updatedAt,
      };
      store.set(id, updated);
      return { ...updated };
    },
  };
}

function makeIdempotency(): IdempotencyStore {
  const store = new Map<string, ReturnForRevisionResponse>();
  return {
    async get(key: string): Promise<ReturnForRevisionResponse | null> {
      const v = store.get(key);
      return v === undefined ? null : { ...v };
    },
    async put(key: string, value: ReturnForRevisionResponse): Promise<void> {
      store.set(key, { ...value });
    },
  };
}

const basePlan: FundPlanRecord = {
  id: 'plan-1',
  planNo: 'FP-2024-0001',
  status: 'SUBMITTED',
  revision: 3,
  updatedAt: '2024-01-01T00:00:00.000Z',
};

function makeHandler(plans: FundPlanRecord[] = [basePlan]) {
  return createFundPlanHandler({
    repo: makeRepo(plans),
    idempotency: makeIdempotency(),
    now: () => new Date('2024-02-01T00:00:00.000Z'),
    newId: () => 'generated-id',
  });
}

describe('fundPlan.returnForRevision', () => {
  it('正常路径：SUBMITTED 计划退回修订', async () => {
    const handler = makeHandler();
    const res = await handler.handle({
      planId: 'plan-1',
      reason: '金额需要调整',
      operatorId: 'user-9',
      idempotencyKey: 'idem-1',
      expectedRevision: 3,
    });

    expect(res.status).toBe(200);
    if (isFundPlanError(res.body)) {
      throw new Error(`unexpected error: ${res.body.code}`);
    }
    expect(res.body.planId).toBe('plan-1');
    expect(res.body.planNo).toBe('FP-2024-0001');
    expect(res.body.status).toBe('REVISION');
    expect(res.body.revision).toBe(4);
    expect(res.body.updatedAt).toBe('2024-02-01T00:00:00.000Z');
    expect(res.body.idempotencyKey).toBe('idem-1');
  });

  it('参数非法：缺少 planId 返回 400 INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const res = await handler.handle({
      reason: 'x',
      operatorId: 'user-9',
      idempotencyKey: 'idem-2',
      expectedRevision: 3,
    });

    expect(res.status).toBe(400);
    if (!isFundPlanError(res.body)) {
      throw new Error('expected error body');
    }
    expect(res.body.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：expectedRevision 非整数返回 400', async () => {
    const handler = makeHandler();
    const res = await handler.handle({
      planId: 'plan-1',
      reason: 'x',
      operatorId: 'user-9',
      idempotencyKey: 'idem-3',
      expectedRevision: 1.5,
    });

    expect(res.status).toBe(400);
    if (!isFundPlanError(res.body)) {
      throw new Error('expected error body');
    }
    expect(res.body.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：同一 idempotencyKey 返回首次结果且不重复推进版本', async () => {
    const handler = makeHandler();
    const payload = {
      planId: 'plan-1',
      reason: '金额需要调整',
      operatorId: 'user-9',
      idempotencyKey: 'idem-dup',
      expectedRevision: 3,
    };

    const first = await handler.handle(payload);
    const second = await handler.handle(payload);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    if (isFundPlanError(first.body) || isFundPlanError(second.body)) {
      throw new Error('expected success bodies');
    }
    expect(second.body).toEqual(first.body);
    expect(second.body.revision).toBe(4);
  });

  it('状态不允许：DRAFT 计划退回修订返回 409', async () => {
    const handler = makeHandler([{ ...basePlan, status: 'DRAFT' }]);
    const res = await handler.handle({
      planId: 'plan-1',
      reason: 'x',
      operatorId: 'user-9',
      idempotencyKey: 'idem-4',
      expectedRevision: 3,
    });

    expect(res.status).toBe(409);
    if (!isFundPlanError(res.body)) {
      throw new Error('expected error body');
    }
    expect(res.body.code).toBe('INVALID_STATUS_TRANSITION');
  });

  it('版本冲突：expectedRevision 不匹配返回 409', async () => {
    const handler = makeHandler();
    const res = await handler.handle({
      planId: 'plan-1',
      reason: 'x',
      operatorId: 'user-9',
      idempotencyKey: 'idem-5',
      expectedRevision: 99,
    });

    expect(res.status).toBe(409);
    if (!isFundPlanError(res.body)) {
      throw new Error('expected error body');
    }
    expect(res.body.code).toBe('REVISION_CONFLICT');
  });
});
