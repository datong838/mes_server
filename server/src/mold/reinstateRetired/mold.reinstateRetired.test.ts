import { describe, expect, it } from 'vitest';
import {
  createInMemoryIdempotencyStore,
  createInMemoryMoldRepo,
  createReinstateRetiredHandler,
  type MoldRecord,
  type ReinstateRetiredHandler,
  type ReinstateRetiredResult,
} from './mold.reinstateRetired.handler.js';

const BASE_TIME = Date.parse('2024-06-01T00:00:00.000Z');

function seedRecords(): MoldRecord[] {
  return [
    {
      moldId: 'MOLD-001',
      status: 'RETIRED',
      retiredAt: '2024-01-01T00:00:00.000Z',
      reinstatedAt: null,
      version: 3,
      updatedAt: '2024-01-01T00:00:00.000Z',
    },
    {
      moldId: 'MOLD-002',
      status: 'ACTIVE',
      retiredAt: null,
      reinstatedAt: null,
      version: 1,
      updatedAt: '2024-01-02T00:00:00.000Z',
    },
  ];
}

interface Harness {
  handler: ReinstateRetiredHandler;
  repo: ReturnType<typeof createInMemoryMoldRepo>;
  advance: (ms: number) => void;
}

function makeHarness(): Harness {
  const repo = createInMemoryMoldRepo(seedRecords());
  const idempotency = createInMemoryIdempotencyStore();
  let clock = BASE_TIME;
  const handler = createReinstateRetiredHandler({
    repo,
    idempotency,
    now: () => new Date(clock),
  });
  return {
    handler,
    repo,
    advance(ms: number): void {
      clock += ms;
    },
  };
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    moldId: 'MOLD-001',
    operatorId: 'user-001',
    reason: '客户复单，恢复生产',
    requestId: 'req-0001-aaaa',
    ...overrides,
  };
}

function errorCodeOf(result: ReinstateRetiredResult): string {
  return result.ok ? 'OK' : result.error.code;
}

describe('mold.reinstateRetired', () => {
  it('正常路径：停用模具恢复为 ACTIVE，版本 +1 且落库', () => {
    const { handler, repo } = makeHarness();

    const result = handler(validPayload());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(`期望成功，实际错误码 ${result.error.code}`);
    }
    expect(result.data).toEqual({
      moldId: 'MOLD-001',
      status: 'ACTIVE',
      reinstatedAt: '2024-06-01T00:00:00.000Z',
      version: 4,
      replayed: false,
    });

    const stored = repo.findById('MOLD-001');
    expect(stored).not.toBeNull();
    expect(stored?.status).toBe('ACTIVE');
    expect(stored?.version).toBe(4);
    expect(stored?.retiredAt).toBeNull();
    expect(stored?.reinstatedAt).toBe('2024-06-01T00:00:00.000Z');
  });

  it('参数非法：空 body / 非法 moldId / 非法 requestId / 非法 reason / 非法版本号均返回 INVALID_ARGUMENT 且无副作用', () => {
    const { handler, repo } = makeHarness();

    expect(errorCodeOf(handler(null))).toBe('INVALID_ARGUMENT');
    expect(errorCodeOf(handler('not-an-object'))).toBe('INVALID_ARGUMENT');
    expect(errorCodeOf(handler(validPayload({ moldId: '' })))).toBe('INVALID_ARGUMENT');
    expect(errorCodeOf(handler(validPayload({ requestId: 'short' })))).toBe('INVALID_ARGUMENT');
    expect(errorCodeOf(handler(validPayload({ reason: '   ' })))).toBe('INVALID_ARGUMENT');
    expect(errorCodeOf(handler(validPayload({ operatorId: 123 })))).toBe('INVALID_ARGUMENT');
    expect(errorCodeOf(handler(validPayload({ expectedVersion: 0 })))).toBe('INVALID_ARGUMENT');
    expect(errorCodeOf(handler(validPayload({ expectedVersion: 1.5 })))).toBe('INVALID_ARGUMENT');

    const stored = repo.findById('MOLD-001');
    expect(stored?.status).toBe('RETIRED');
    expect(stored?.version).toBe(3);
  });

  it('重复提交：同一 requestId 重放返回首次结果，不重复变更状态', () => {
    const { handler, repo, advance } = makeHarness();

    const first = handler(validPayload());
    advance(60_000);
    const second = handler(validPayload());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('期望两次调用均成功');
    }
    expect(second.data).toEqual({ ...first.data, replayed: true });
    expect(second.data.reinstatedAt).toBe(first.data.reinstatedAt);
    expect(second.data.version).toBe(first.data.version);

    const stored = repo.findById('MOLD-001');
    expect(stored?.version).toBe(4);
    expect(stored?.reinstatedAt).toBe('2024-06-01T00:00:00.000Z');
  });

  it('幂等冲突：同一 requestId 携带不同参数返回 IDEMPOTENCY_CONFLICT', () => {
    const { handler, repo } = makeHarness();

    const first = handler(validPayload());
    expect(first.ok).toBe(true);

    const conflict = handler(validPayload({ moldId: 'MOLD-002' }));
    expect(errorCodeOf(conflict)).toBe('IDEMPOTENCY_CONFLICT');

    const conflict2 = handler(validPayload({ reason: '另一个完全不同的原因' }));
    expect(errorCodeOf(conflict2)).toBe('IDEMPOTENCY_CONFLICT');

    // 原模具状态未被冲突请求影响，第二个模具也未被修改
    expect(repo.findById('MOLD-001')?.status).toBe('ACTIVE');
    expect(repo.findById('MOLD-002')?.status).toBe('ACTIVE');
    expect(repo.findById('MOLD-002')?.version).toBe(1);
  });

  it('业务错误码：模具不存在 / 非停用状态 / 版本冲突', () => {
    const { handler, repo } = makeHarness();

    expect(errorCodeOf(handler(validPayload({ moldId: 'MOLD-999' })))).toBe('MOLD_NOT_FOUND');
    expect(
      errorCodeOf(handler(validPayload({ moldId: 'MOLD-002', requestId: 'req-0002-bbbb' }))),
    ).toBe('MOLD_NOT_RETIRED');
    expect(errorCodeOf(handler(validPayload({ expectedVersion: 1 })))).toBe('VERSION_CONFLICT');

    // 所有失败请求均不得改变模具状态
    expect(repo.findById('MOLD-001')?.status).toBe('RETIRED');
    expect(repo.findById('MOLD-001')?.version).toBe(3);
    expect(repo.findById('MOLD-002')?.status).toBe('ACTIVE');
  });

  it('乐观锁通过：expectedVersion 与当前版本一致时恢复成功', () => {
    const { handler, repo } = makeHarness();

    const result = handler(validPayload({ expectedVersion: 3 }));

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(`期望成功，实际错误码 ${result.error.code}`);
    }
    expect(result.data.version).toBe(4);
    expect(repo.findById('MOLD-001')?.status).toBe('ACTIVE');
  });
});
