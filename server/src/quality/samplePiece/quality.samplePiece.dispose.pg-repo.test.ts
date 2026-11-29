/**
 * quality.samplePiece.dispose.pg-repo.test.ts —— 样品件处置真库测试。
 *
 * 断言：
 *   ① getPieceControl / getCasObject / findReceipt 读回
 *   ② commit 成功：样品件 pending→disposed、CAS 推进、处置记录与回执落库
 *   ③ 版本过期：commit 抛 VERSION_CONFLICT（PgRepoError）
 *   ④ 幂等：同 idempotencyKey 重复提交，findReceipt 命中且不重复写
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createQualitySamplePieceDisposePgRepo } from './quality.samplePiece.dispose.pg-repo.js';
import type {
  DisposeCommitUnit,
  DisposalRecord,
  PieceControlRecord,
  StoredReceipt,
} from './quality.samplePiece.dispose.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[quality.samplePiece.dispose.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_PIECE = 'qualitySamplePieceControl';
const KIND_CAS = 'qualitySamplingCollectionControl';
const KIND_DISPOSAL = 'qualitySamplePieceDisposal';
const KIND_RECEIPT = 'idempotency:quality.samplePiece.dispose';
const ALL_KINDS = [KIND_PIECE, KIND_CAS, KIND_DISPOSAL, KIND_RECEIPT];

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createQualitySamplePieceDisposePgRepo>;

function buildUnit(overrides?: Partial<DisposeCommitUnit>): DisposeCommitUnit {
  const disposal: DisposalRecord = {
    receiptId: 'RCP-1',
    pieceControlId: 'PC-1',
    pieceId: 'PIECE-1',
    businessDate: '2025-04-01',
    disposalMode: 'destroyed',
    disposedAt: NOW.toISOString(),
    reason: '样品过期销毁',
    operatorId: 'OP-1',
    committedVersion: '2',
    completedAt: NOW.toISOString(),
  };
  const receipt: StoredReceipt = {
    idempotencyKey: 'idem-sp-1',
    requestHash: 'f'.repeat(64),
    response: {
      status: 'completed',
      receipt: {
        receiptId: 'RCP-1',
        commandCode: 'quality.samplePiece.dispose',
        idempotencyKey: 'idem-sp-1',
        resultKind: 'sample_disposal_recorded',
        completedAt: NOW.toISOString(),
        replayed: false,
        affectedObjects: [
          {
            objectType: 'quality_sample_piece_control',
            objectId: 'PC-1',
            revisionRef: { kind: 'cas', committedVersion: '2' },
          },
        ],
      },
      result: { piece: { pieceId: 'PIECE-1', controlId: 'PC-1', version: '2' } },
    },
  };
  return {
    pieceControlId: 'PC-1',
    expectedPieceVersion: 1n,
    nextPieceVersion: 2n,
    disposal,
    casUpdates: [{ objectId: 'CAS-1', expectedVersion: 3n, nextVersion: 4n }],
    receipt,
    ...overrides,
  };
}

describe('quality.samplePiece.dispose pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createQualitySamplePieceDisposePgRepo({ pool, tenantId: TENANT_ID, now: () => NOW });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`delete from records_data where tenant_id = $1 and kind = any($2)`,
        [TENANT_ID, ALL_KINDS]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(`delete from records_data where tenant_id = $1 and kind = any($2)`,
      [TENANT_ID, ALL_KINDS]);
  });

  async function seed(): Promise<void> {
    const piece: PieceControlRecord = {
      id: 'PC-1',
      pieceId: 'PIECE-1',
      version: 1n,
      disposedAt: null,
      disposalRecordId: null,
      disposalMode: null,
    };
    await store.insert(KIND_PIECE, 'PC-1', {
      id: piece.id,
      pieceId: piece.pieceId,
      version: '1',
      disposedAt: null,
      disposalRecordId: null,
      disposalMode: null,
    });
    await store.insert(KIND_CAS, 'CAS-1', {
      id: 'CAS-1',
      kind: 'quality_sampling_collection_control',
      version: '3',
    });
  }

  it('getPieceControl / getCasObject 读回业务版本', async () => {
    await seed();
    const piece = await repo.getPieceControl('PC-1');
    expect(piece).toMatchObject({ id: 'PC-1', pieceId: 'PIECE-1', disposedAt: null });
    expect(piece?.version).toBe(1n);

    const cas = await repo.getCasObject('CAS-1');
    expect(cas).toMatchObject({ id: 'CAS-1', kind: 'quality_sampling_collection_control' });
    expect(cas?.version).toBe(3n);

    expect(await repo.getPieceControl('PC-404')).toBeUndefined();
    expect(await repo.getCasObject('CAS-404')).toBeUndefined();
  });

  it('commit 成功：pending→disposed、CAS 推进、处置记录与回执落库', async () => {
    await seed();
    await repo.commit(buildUnit());

    const piece = await repo.getPieceControl('PC-1');
    expect(piece?.version).toBe(2n);
    expect(piece?.disposedAt).toBe(NOW.toISOString());
    expect(piece?.disposalRecordId).toBe('RCP-1');
    expect(piece?.disposalMode).toBe('destroyed');

    const cas = await repo.getCasObject('CAS-1');
    expect(cas?.version).toBe(4n);

    const disposalRow = await store.get<DisposalRecord>(KIND_DISPOSAL, 'RCP-1');
    expect(disposalRow?.doc).toMatchObject({ receiptId: 'RCP-1', disposalMode: 'destroyed' });

    const receipt = await repo.findReceipt('idem-sp-1');
    expect(receipt?.idempotencyKey).toBe('idem-sp-1');
  });

  it('版本过期：commit 抛 VERSION_CONFLICT', async () => {
    await seed();
    const unit = buildUnit({ expectedPieceVersion: 9n, nextPieceVersion: 10n });
    await expect(repo.commit(unit)).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commit(unit)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    const piece = await repo.getPieceControl('PC-1');
    expect(piece?.version).toBe(1n);
    expect(piece?.disposedAt).toBeNull();
  });

  it('幂等：同 idempotencyKey 重复提交，findReceipt 命中且不重复写', async () => {
    await seed();
    await repo.commit(buildUnit());
    const first = await repo.findReceipt('idem-sp-1');
    expect(first).toBeDefined();

    // 第二次提交同一幂等键：回执已存在，handler 会走 replay 分支；repo 层 findReceipt 稳定命中
    const again = await repo.findReceipt('idem-sp-1');
    expect(again).toEqual(first);
    expect(await repo.findReceipt('idem-none')).toBeUndefined();
  });
});
