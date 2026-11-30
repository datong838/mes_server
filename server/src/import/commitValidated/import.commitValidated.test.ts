import { describe, expect, it } from 'vitest';
import {
  buildIdempotencyKey,
  handleCommitValidated,
  validateInput,
  type CommitResult,
  type ImportRepo,
  type StagingRow,
} from './import.commitValidated.handler.js';

interface FakeState {
  batches: Map<string, { batchId: string; status: string }>;
  rows: Map<string, StagingRow[]>;
  commits: Map<string, CommitResult>;
}

function makeRepo(state: FakeState): ImportRepo {
  return {
    async findBatch(batchId) {
      return state.batches.get(batchId) ?? null;
    },
    async listValidatedRows(batchId) {
      return (state.rows.get(batchId) ?? []).filter((r) => r.status === 'validated');
    },
    async findCommitRecord(idempotencyKey) {
      return state.commits.get(idempotencyKey) ?? null;
    },
    async commitRows(batchId, rows, idempotencyKey) {
      const result: CommitResult = {
        batchId,
        committedCount: rows.length,
        skippedCount: 0,
        idempotencyKey,
        alreadyCommitted: false,
      };
      state.commits.set(idempotencyKey, result);
      const batch = state.batches.get(batchId);
      if (batch) {
        state.batches.set(batchId, { ...batch, status: 'committed' });
      }
      return result;
    },
  };
}

function seed(): FakeState {
  const state: FakeState = {
    batches: new Map([['batch_001', { batchId: 'batch_001', status: 'validated' }]]),
    rows: new Map([
      [
        'batch_001',
        [
          { rowId: 'r1', batchId: 'batch_001', status: 'validated', payload: { a: 1 } },
          { rowId: 'r2', batchId: 'batch_001', status: 'validated', payload: { a: 2 } },
          { rowId: 'r3', batchId: 'batch_001', status: 'rejected', payload: { a: 3 } },
        ],
      ],
    ]),
    commits: new Map(),
  };
  return state;
}

describe('import.commitValidated', () => {
  it('正常路径：提交已校验批次', async () => {
    const state = seed();
    const repo = makeRepo(state);
    const key = buildIdempotencyKey('batch_001', 'op_1');
    const res = await handleCommitValidated(repo, {
      batchId: 'batch_001',
      idempotencyKey: key,
      operatorId: 'op_1',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.batchId).toBe('batch_001');
      expect(res.data.committedCount).toBe(2);
      expect(res.data.alreadyCommitted).toBe(false);
    }
    expect(state.batches.get('batch_001')?.status).toBe('committed');
  });

  it('参数非法：batchId 与 idempotencyKey 校验失败', async () => {
    const repo = makeRepo(seed());
    const badBatch = await handleCommitValidated(repo, {
      batchId: 'bad id!',
      idempotencyKey: 'imp:abcdefgh1234',
    });
    expect(badBatch.ok).toBe(false);
    if (!badBatch.ok) expect(badBatch.code).toBe('INVALID_ARGUMENT');

    const badKey = await handleCommitValidated(repo, {
      batchId: 'batch_001',
      idempotencyKey: 'short',
    });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.code).toBe('INVALID_ARGUMENT');

    const direct = validateInput({ batchId: 123, idempotencyKey: 'imp:abcdefgh1234' });
    expect('ok' in direct && direct.ok === false).toBe(true);
  });

  it('重复提交：相同幂等键返回已提交结果', async () => {
    const state = seed();
    const repo = makeRepo(state);
    const key = buildIdempotencyKey('batch_001', null);
    const first = await handleCommitValidated(repo, { batchId: 'batch_001', idempotencyKey: key });
    expect(first.ok).toBe(true);
    const second = await handleCommitValidated(repo, { batchId: 'batch_001', idempotencyKey: key });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data.alreadyCommitted).toBe(true);
      expect(second.data.committedCount).toBe(2);
    }
  });

  it('批次不存在返回 BATCH_NOT_FOUND', async () => {
    const repo = makeRepo(seed());
    const res = await handleCommitValidated(repo, {
      batchId: 'batch_missing',
      idempotencyKey: 'imp:missingbatch01',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('BATCH_NOT_FOUND');
  });
});
