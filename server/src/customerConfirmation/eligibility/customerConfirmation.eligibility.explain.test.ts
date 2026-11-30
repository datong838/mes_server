import { describe, it, expect, beforeEach } from 'vitest';
import {
  handleExplain,
  explainEligibility,
  isHandlerError,
  type EligibilityRecord,
  type ExplainResponse,
  type HandlerDeps,
  type IdempotencyStore,
  type EligibilityRepo,
} from './customerConfirmation.eligibility.explain.handler.js';

function makeRecord(overrides: Partial<EligibilityRecord> = {}): EligibilityRecord {
  return {
    customerId: 'C-1',
    orderId: 'O-1',
    status: 'ELIGIBLE',
    rules: [
      { ruleId: 'R1', description: '客户已实名', passed: true },
      { ruleId: 'R2', description: '订单金额在授信内', passed: true },
    ],
    evaluatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

class InMemoryRepo implements EligibilityRepo {
  constructor(private readonly records: EligibilityRecord[]) {}
  async findByCustomerAndOrder(
    customerId: string,
    orderId: string,
  ): Promise<EligibilityRecord | null> {
    return (
      this.records.find(
        (r) => r.customerId === customerId && r.orderId === orderId,
      ) ?? null
    );
  }
}

class InMemoryIdempotency implements IdempotencyStore {
  private readonly store = new Map<string, ExplainResponse>();
  async get(key: string): Promise<ExplainResponse | null> {
    return this.store.get(key) ?? null;
  }
  async set(key: string, value: ExplainResponse): Promise<void> {
    this.store.set(key, value);
  }
  size(): number {
    return this.store.size;
  }
}

let deps: HandlerDeps;
let idem: InMemoryIdempotency;

beforeEach(() => {
  idem = new InMemoryIdempotency();
  deps = {
    repo: new InMemoryRepo([makeRecord()]),
    idempotency: idem,
    newId: () => 'generated-id',
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
});

describe('customerConfirmation.eligibility.explain', () => {
  it('正常路径：返回资格解释结果', async () => {
    const result = await handleExplain(
      { customerId: 'C-1', orderId: 'O-1', requestId: 'req-1' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.eligible).toBe(true);
      expect(result.value.status).toBe('ELIGIBLE');
      expect(result.value.failedRules).toHaveLength(0);
      expect(result.value.requestId).toBe('req-1');
      expect(result.value.summary).toContain('通过');
    }
  });

  it('参数非法：缺少 customerId 返回 INVALID_ARGUMENT', async () => {
    const result = await handleExplain({ orderId: 'O-1' }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(result.error.details?.field).toBe('customerId');
    }
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    const result = await handleExplain('not-an-object', deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：相同 requestId 命中幂等缓存', async () => {
    const input = { customerId: 'C-1', orderId: 'O-1', requestId: 'req-dup' };
    const first = await handleExplain(input, deps);
    const second = await handleExplain(input, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
    expect(idem.size()).toBe(1);
  });

  it('未找到记录返回 NOT_FOUND', async () => {
    const result = await handleExplain(
      { customerId: 'C-404', orderId: 'O-404' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('explainEligibility 汇总失败规则', () => {
    const record = makeRecord({
      status: 'INELIGIBLE',
      rules: [
        { ruleId: 'R1', description: '客户已实名', passed: true },
        {
          ruleId: 'R2',
          description: '订单金额在授信内',
          passed: false,
          reasonCode: 'OVER_LIMIT',
        },
      ],
    });
    const resp = explainEligibility(record, 'req-x');
    expect(resp.eligible).toBe(false);
    expect(resp.failedRules).toHaveLength(1);
    expect(resp.summary).toContain('OVER_LIMIT');
  });

  it('isHandlerError 正确识别错误对象', () => {
    const err = { code: 'NOT_FOUND', message: 'x' } as const;
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError({ foo: 1 })).toBe(false);
  });
});
