import { describe, expect, it } from 'vitest';
import {
  finishExecution,
  isHandlerError,
  type ExecutionRecord,
  type FinishExecutionDeps,
  type FinishExecutionRepo,
} from './production.finishExecution.handler.js';

interface InMemoryRepo extends FinishExecutionRepo {
  store: Map<string, ExecutionRecord>;
}

function createRepo(seed: ExecutionRecord[]): InMemoryRepo {
  const store = new Map<string, ExecutionRecord>();
  for (const record of seed) {
    store.set(record.executionId, { ...record });
  }
  const repo: InMemoryRepo = {
    store,
    async findById(executionId: string): Promise<ExecutionRecord | null> {
      const found = store.get(executionId);
      return found ? { ...found } : null;
    },
    async markFinished(
      executionId: string,
      patch: {
        finishedQuantity: number;
        scrapQuantity: number;
        finishedAt: string;
        remark: string | null;
      },
    ): Promise<ExecutionRecord> {
      const current = store.get(executionId);
      if (!current) {
        throw new Error(`execution ${executionId} not found`);
      }
      const updated: ExecutionRecord = {
        ...current,
        finishedQuantity: patch.finishedQuantity,
        scrapQuantity: patch.scrapQuantity,
        finishedAt: patch.finishedAt,
        remark: patch.remark,
        status: 'FINISHED',
      };
      store.set(executionId, updated);
      return { ...updated };
    },
  };
  return repo;
}

function baseRecord(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    executionId: 'exec-1',
    workOrderId: 'wo-1',
    operatorId: 'op-1',
    finishedQuantity: 0,
    scrapQuantity: 0,
    finishedAt: '',
    status: 'IN_PROGRESS',
    remark: null,
    ...overrides,
  };
}

function makeDeps(seed: ExecutionRecord[]): FinishExecutionDeps {
  return {
    repo: createRepo(seed),
    newId: () => 'trace-fixed',
    now: () => new Date('2024-05-01T10:00:00.000Z'),
  };
}

describe('production.finishExecution handler', () => {
  it('finishes an in-progress execution (normal path)', async () => {
    const deps = makeDeps([baseRecord()]);
    const result = await finishExecution(
      {
        executionId: 'exec-1',
        workOrderId: 'wo-1',
        operatorId: 'op-1',
        finishedQuantity: 12,
        scrapQuantity: 1,
        remark: 'done',
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.status).toBe('FINISHED');
    expect(result.data.finishedQuantity).toBe(12);
    expect(result.data.scrapQuantity).toBe(1);
    expect(result.data.finishedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.remark).toBe('done');
    expect(result.data.idempotent).toBe(false);
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const deps = makeDeps([baseRecord()]);
    const result = await finishExecution(
      {
        executionId: 'exec-1',
        workOrderId: 'wo-1',
        operatorId: 'op-1',
        finishedQuantity: -5,
      },
      deps,
    );

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('INVALID_INPUT');
    expect(result.error.details?.field).toBe('finishedQuantity');
  });

  it('is idempotent on repeated submission', async () => {
    const deps = makeDeps([baseRecord()]);
    const payload = {
      executionId: 'exec-1',
      workOrderId: 'wo-1',
      operatorId: 'op-1',
      finishedQuantity: 7,
    };

    const first = await finishExecution(payload, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected first success');
    }
    expect(first.data.idempotent).toBe(false);

    const second = await finishExecution(payload, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected second success');
    }
    expect(second.data.idempotent).toBe(true);
    expect(second.data.finishedQuantity).toBe(first.data.finishedQuantity);
    expect(second.data.finishedAt).toBe(first.data.finishedAt);
  });

  it('returns NOT_FOUND for unknown execution', async () => {
    const deps = makeDeps([]);
    const result = await finishExecution(
      {
        executionId: 'missing',
        workOrderId: 'wo-1',
        operatorId: 'op-1',
        finishedQuantity: 3,
      },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('exposes a generic handler error guard', () => {
    const err = { code: 'CONFLICT', message: 'x' } as const;
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError({ foo: 1 })).toBe(false);
  });
});
