import { describe, expect, it } from 'vitest';
import {
  createInMemoryMaterialRepo,
  isMaterialError,
  reverseCustodyTransferHandler,
  type CustodyTransferRecord,
  type HandlerDeps,
  type MaterialRepo,
  type ReverseCustodyTransferRequest,
} from './material.reverseCustodyTransfer.handler.js';

interface SeedableRepo extends MaterialRepo {
  __seed: (r: CustodyTransferRecord) => void;
}

function makeRepo(seed?: CustodyTransferRecord): SeedableRepo {
  const base = createInMemoryMaterialRepo();
  const transfers = new Map<string, CustodyTransferRecord>();
  if (seed !== undefined) {
    transfers.set(seed.transferNo, seed);
  }
  const repo: SeedableRepo = {
    __seed: (r: CustodyTransferRecord) => {
      transfers.set(r.transferNo, r);
    },
    findTransfer: async (transferNo: string) => transfers.get(transferNo) ?? null,
    findReversalByIdempotencyKey: base.findReversalByIdempotencyKey,
    saveReversal: base.saveReversal,
    markTransferReversed: async (transferNo: string) => {
      const existing = transfers.get(transferNo);
      if (existing !== undefined) {
        transfers.set(transferNo, { ...existing, status: 'reversed' });
      }
      await base.markTransferReversed(transferNo);
    },
  };
  return repo;
}

function makeDeps(repo: MaterialRepo): HandlerDeps {
  let seq = 0;
  return {
    repo,
    newId: () => {
      seq += 1;
      return `REV-${seq}`;
    },
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

const seedTransfer: CustodyTransferRecord = {
  transferNo: 'TR-001',
  holderId: 'HOLDER-A',
  status: 'completed',
  items: [
    { materialCode: 'MAT-1', quantity: 10, unit: 'kg' },
    { materialCode: 'MAT-2', quantity: 5, unit: 'pcs' },
  ],
};

const validRequest: ReverseCustodyTransferRequest = {
  idempotencyKey: 'idem-1',
  transferNo: 'TR-001',
  targetHolderId: 'HOLDER-B',
  operatorId: 'OP-1',
  items: [{ materialCode: 'MAT-1', quantity: 4, unit: 'kg' }],
  remark: 'partial return',
};

describe('material.reverseCustodyTransfer', () => {
  it('正常路径：成功创建反向托管转移单', async () => {
    const repo = makeRepo(seedTransfer);
    const result = await reverseCustodyTransferHandler(validRequest, makeDeps(repo));

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.reversalNo).toBe('REV-1');
    expect(result.data.transferNo).toBe('TR-001');
    expect(result.data.status).toBe('completed');
    expect(result.data.idempotent).toBe(false);
    expect(result.data.processedAt).toBe('2024-01-01T00:00:00.000Z');

    const transfer = await repo.findTransfer('TR-001');
    expect(transfer?.status).toBe('reversed');
  });

  it('参数非法：缺少 items 返回 INVALID_ARGUMENT', async () => {
    const repo = makeRepo(seedTransfer);
    const bad = {
      idempotencyKey: 'idem-2',
      transferNo: 'TR-001',
      targetHolderId: 'HOLDER-B',
      operatorId: 'OP-1',
      items: [],
    };
    const result = await reverseCustodyTransferHandler(bad, makeDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(isMaterialError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：数量超过原单返回 QUANTITY_EXCEEDS_ORIGINAL', async () => {
    const repo = makeRepo(seedTransfer);
    const over: ReverseCustodyTransferRequest = {
      ...validRequest,
      idempotencyKey: 'idem-3',
      items: [{ materialCode: 'MAT-1', quantity: 99, unit: 'kg' }],
    };
    const result = await reverseCustodyTransferHandler(over, makeDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('QUANTITY_EXCEEDS_ORIGINAL');
  });

  it('重复提交：同一幂等键返回同一结果且 idempotent=true', async () => {
    const repo = makeRepo(seedTransfer);
    const deps = makeDeps(repo);

    const first = await reverseCustodyTransferHandler(validRequest, deps);
    const second = await reverseCustodyTransferHandler(validRequest, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.data.idempotent).toBe(true);
    expect(second.data.reversalNo).toBe(first.data.reversalNo);
    expect(second.data.processedAt).toBe(first.data.processedAt);
  });

  it('原单不存在返回 TRANSFER_NOT_FOUND', async () => {
    const repo = makeRepo();
    const result = await reverseCustodyTransferHandler(validRequest, makeDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('TRANSFER_NOT_FOUND');
  });
});
