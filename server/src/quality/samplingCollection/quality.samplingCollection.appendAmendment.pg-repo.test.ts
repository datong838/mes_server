/**
 * quality.samplingCollection.appendAmendment.pg-repo.test.ts —— 真库测试。
 *
 * 断言：
 *   ① applyAmendment 推进版本并写入不可变 amendment 记录
 *   ② 版本过期 → 抛 VERSION_CONFLICT
 *   ③ collection 不存在 → 抛 NOT_FOUND
 *   ④ 幂等记录 put → get 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import {
  createAppendAmendmentIdempotencyStore,
  createQualitySamplingCollectionAppendAmendmentPgRepo,
} from './quality.samplingCollection.appendAmendment.pg-repo.js';
import {
  AMENDMENT_SCHEMA_VERSION,
  COMMAND_CODE,
  RESULT_KIND,
  type AppendAmendmentResponse,
  type ApplyAmendmentInput,
  type DescriptionSupplementAmendment,
} from './quality.samplingCollection.appendAmendment.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[appendAmendment.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_CONTROL = 'qualitySamplingCollectionControl';
const KIND_AMENDMENT = 'qualitySamplingCollectionAmendment';
const KIND_IDEM = 'idempotency:quality.samplingCollection.appendAmendment';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createQualitySamplingCollectionAppendAmendmentPgRepo>;
let idem: ReturnType<typeof createAppendAmendmentIdempotencyStore>;

function makeAmendment(): DescriptionSupplementAmendment {
  return {
    schemaVersion: AMENDMENT_SCHEMA_VERSION,
    kind: 'description_supplement',
    reason: '补充描述',
    sourceInputRevisionId: 'REV-IN-1',
    approvalBindingId: 'APR-1',
    impactSnapshotId: 'IMP-1',
    description: '补充后的描述',
  };
}

function makeInput(overrides: Partial<ApplyAmendmentInput> = {}): ApplyAmendmentInput {
  return {
    collectionId: 'COL-1',
    expectedVersion: '1',
    amendmentId: 'AMD-1',
    revisionNo: 2,
    previousAmendmentId: null,
    contentDigest: 'a'.repeat(64),
    amendment: makeAmendment(),
    committedAt: NOW.toISOString(),
    ...overrides,
  };
}

describe('samplingCollection.appendAmendment pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createQualitySamplingCollectionAppendAmendmentPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
    idem = createAppendAmendmentIdempotencyStore({ pool, tenantId: TENANT_ID, now: () => NOW });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
        [TENANT_ID, KIND_CONTROL, KIND_AMENDMENT, KIND_IDEM],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
      [TENANT_ID, KIND_CONTROL, KIND_AMENDMENT, KIND_IDEM],
    );
  });

  it('findCollection 读回控制记录', async () => {
    await store.insert(KIND_CONTROL, 'COL-1', {
      id: 'COL-1', version: '1', currentAmendmentId: null, currentRevisionNo: 1,
    });
    const found = await repo.findCollection('COL-1');
    expect(found).toMatchObject({ id: 'COL-1', version: '1', currentRevisionNo: 1 });
    expect(await repo.findCollection('COL-404')).toBeUndefined();
  });

  it('applyAmendment：版本推进 + 追加不可变记录', async () => {
    await store.insert(KIND_CONTROL, 'COL-1', {
      id: 'COL-1', version: '1', currentAmendmentId: null, currentRevisionNo: 1,
    });

    const next = await repo.applyAmendment(makeInput());
    expect(next).toMatchObject({
      id: 'COL-1', version: '2', currentAmendmentId: 'AMD-1', currentRevisionNo: 2,
    });

    const list = await repo.listAmendments('COL-1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'AMD-1', collectionId: 'COL-1', revisionNo: 2, previousAmendmentId: null,
    });
  });

  it('applyAmendment：版本过期 → VERSION_CONFLICT', async () => {
    await store.insert(KIND_CONTROL, 'COL-1', {
      id: 'COL-1', version: '2', currentAmendmentId: null, currentRevisionNo: 1,
    });

    await expect(repo.applyAmendment(makeInput({ expectedVersion: '1' })))
      .rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.applyAmendment(makeInput({ expectedVersion: '1' })))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('applyAmendment：collection 不存在 → NOT_FOUND', async () => {
    await expect(repo.applyAmendment(makeInput({ collectionId: 'COL-404' })))
      .rejects.toMatchObject({ code: 'COLLECTION_NOT_FOUND' });
  });

  it('幂等记录：put → get 往返', async () => {
    const response: AppendAmendmentResponse = {
      status: 'completed',
      receipt: {
        receiptId: 'RCP-1',
        commandCode: COMMAND_CODE,
        idempotencyKey: 'idem-1',
        resultKind: RESULT_KIND,
        completedAt: NOW.toISOString(),
        replayed: false,
        affectedObjects: [],
      },
      result: {
        collectionId: 'COL-1',
        amendmentId: 'AMD-1',
        revisionNo: 2,
        previousAmendmentId: null,
        contentDigest: 'a'.repeat(64),
      },
    };
    const record = { fingerprint: 'f'.repeat(64), response };

    await idem.put('idem-1', record);
    expect(await idem.get('idem-1')).toEqual(record);
    expect(await idem.get('idem-none')).toBeUndefined();
  });
});
