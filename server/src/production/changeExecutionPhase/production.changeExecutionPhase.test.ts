import { describe, expect, it } from 'vitest';
import {
  InMemoryExecutionRepo,
  InMemoryIdempotencyRepo,
  createHandler,
  handleChangeExecutionPhase,
  type ChangeExecutionPhaseDeps,
  type ExecutionRecord,
} from './production.changeExecutionPhase.handler.js';

function buildDeps(seed: readonly ExecutionRecord[] = []): ChangeExecutionPhaseDeps {
  let tick = 0;
  return {
    executionRepo: new InMemoryExecutionRepo(seed),
    idempotencyRepo: new InMemoryIdempotencyRepo(),
    now: () => new Date(Date.UTC(2024, 0, 1, 0, 0, tick++)),
  };
}

const seedExecution: ExecutionRecord = {
  executionId: 'exec-1',
  phase: 'PLANNED',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

describe('production.changeExecutionPhase', () => {
  it('正常路径：PLANNED -> RELEASED 成功并返回前后阶段', async () => {
    const deps = buildDeps([seedExecution]);
    const ctx = createHandler(deps);

    const result = await handleChangeExecutionPhase(ctx, {
      executionId: 'exec-1',
      targetPhase: 'RELEASED',
      idempotencyKey: 'idem-1',
      operatorId: 'user-1',
      reason: 'release to shop floor',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.executionId).toBe('exec-1');
    expect(result.value.previousPhase).toBe('PLANNED');
    expect(result.value.currentPhase).toBe('RELEASED');
    expect(result.value.replayed).toBe(false);

    const persisted = await deps.executionRepo.findById('exec-1');
    expect(persisted?.phase).toBe('RELEASED');
  });

  it('参数非法：缺少 executionId 返回 INVALID_ARGUMENT', async () => {
    const deps = buildDeps([seedExecution]);
    const ctx = createHandler(deps);

    const result = await handleChangeExecutionPhase(ctx, {
      targetPhase: 'RELEASED',
      idempotencyKey: 'idem-2',
      operatorId: 'user-1',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.field).toBe('executionId');
  });

  it('参数非法：非法 targetPhase 返回 INVALID_ARGUMENT', async () => {
    const deps = buildDeps([seedExecution]);
    const ctx = createHandler(deps);

    const result = await handleChangeExecutionPhase(ctx, {
      executionId: 'exec-1',
      targetPhase: 'UNKNOWN_PHASE',
      idempotencyKey: 'idem-3',
      operatorId: 'user-1',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.field).toBe('targetPhase');
  });

  it('重复提交：相同 idempotencyKey 返回缓存结果且 replayed=true', async () => {
    const deps = buildDeps([seedExecution]);
    const ctx = createHandler(deps);
    const payload = {
      executionId: 'exec-1',
      targetPhase: 'RELEASED',
      idempotencyKey: 'idem-dup',
      operatorId: 'user-1',
    };

    const first = await handleChangeExecutionPhase(ctx, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handleChangeExecutionPhase(ctx, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.replayed).toBe(true);
    expect(second.value.currentPhase).toBe(first.value.currentPhase);
    expect(second.value.changedAt).toBe(first.value.changedAt);
  });

  it('非法状态迁移：COMPLETED 不可再变更返回 ILLEGAL_TRANSITION', async () => {
    const deps = buildDeps([
      { executionId: 'exec-2', phase: 'COMPLETED', updatedAt: '2024-01-01T00:00:00.000Z' },
    ]);
    const ctx = createHandler(deps);

    const result = await handleChangeExecutionPhase(ctx, {
      executionId: 'exec-2',
      targetPhase: 'IN_PROGRESS',
      idempotencyKey: 'idem-4',
      operatorId: 'user-1',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ILLEGAL_TRANSITION');
  });

  it('执行不存在：返回 NOT_FOUND', async () => {
    const deps = buildDeps([]);
    const ctx = createHandler(deps);

    const result = await handleChangeExecutionPhase(ctx, {
      executionId: 'missing',
      targetPhase: 'RELEASED',
      idempotencyKey: 'idem-5',
      operatorId: 'user-1',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
