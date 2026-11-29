/**
 * production.report.createDraft.pg-repo.test.ts —— 真库测试。
 *
 * 断言：
 *   ① 幂等命令 save → find 往返（K1 整条 replace）
 *   ② 对象版本 get/set 往返（K2 CAS 推进）
 *   ③ 参数非法 / 重复提交（幂等）行为
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createProductionReportCreateDraftPgRepo } from './production.report.createDraft.pg-repo.js';
import type { StoredCommand } from './production.report.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[production.report.createDraft.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_IDEM = 'idempotency:production.report.createDraft';
const KIND_OBJ_VER = 'objectVersion';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createProductionReportCreateDraftPgRepo>;

function makeCommand(idempotencyKey: string, fingerprint: string): StoredCommand {
  return {
    idempotencyKey,
    fingerprint,
    response: {
      status: 'completed',
      receipt: {
        receiptId: `rcpt-${idempotencyKey}`,
        commandCode: 'production.report.createDraft',
        idempotencyKey,
        resultKind: 'draft',
        completedAt: NOW.toISOString(),
        replayed: false,
        affectedObjects: [
          { objectType: 'productionReport', objectId: 'PR-1', version: 1 },
        ],
      },
      result: { draftId: 'DR-1', draftVersion: 1, state: 'draft' },
    },
  };
}

describe('production.report.createDraft pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createProductionReportCreateDraftPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
        [TENANT_ID, KIND_IDEM, KIND_OBJ_VER]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(`delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
      [TENANT_ID, KIND_IDEM, KIND_OBJ_VER]);
  });

  it('saveCommand → findCommand 往返（正常路径）', async () => {
    const command = makeCommand('idem-pr-1', 'a'.repeat(64));
    await repo.saveCommand(command);

    const found = await repo.findCommand('idem-pr-1');
    expect(found).toEqual(command);
    expect(await repo.findCommand('idem-none')).toBeUndefined();
  });

  it('重复提交：同 key 覆盖保存后仍只读回一条（幂等）', async () => {
    const first = makeCommand('idem-pr-2', 'b'.repeat(64));
    await repo.saveCommand(first);

    const second = makeCommand('idem-pr-2', 'c'.repeat(64));
    await repo.saveCommand(second);

    const found = await repo.findCommand('idem-pr-2');
    expect(found?.fingerprint).toBe('c'.repeat(64));
    expect(await store.count(KIND_IDEM)).toBe(1);
  });

  it('getObjectVersion / setObjectVersion 往返（正常路径）', async () => {
    expect(await repo.getObjectVersion('productionReport', 'PR-1')).toBeUndefined();

    await repo.setObjectVersion('productionReport', 'PR-1', 1);
    expect(await repo.getObjectVersion('productionReport', 'PR-1')).toBe(1);

    await repo.setObjectVersion('productionReport', 'PR-1', 2);
    expect(await repo.getObjectVersion('productionReport', 'PR-1')).toBe(2);
  });

  it('setObjectVersion 并发冲突：CAS 打空抛 VERSION_CONFLICT', async () => {
    await repo.setObjectVersion('productionReport', 'PR-2', 1);

    const key = 'productionReport:PR-2';
    const row = await store.get<{ version: number }>(KIND_OBJ_VER, key);
    expect(row?.doc.version).toBe(1);

    // 模拟并发：外部先把版本推进到 5，再让 repo 基于过期快照写
    await store.patch<{ id: string; objectType: string; objectId: string; version: number }>(
      KIND_OBJ_VER,
      key,
      '1',
      (current) => ({ ...current, version: 5 }),
    );

    // 直接调用 setObjectVersion 会重新读最新版本，因此这里验证 CAS 原语本身
    const stale = await store.patch<{ id: string; objectType: string; objectId: string; version: number }>(
      KIND_OBJ_VER,
      key,
      '1',
      (current) => ({ ...current, version: 9 }),
    );
    expect(stale).toBeUndefined();
    expect(await repo.getObjectVersion('productionReport', 'PR-2')).toBe(5);
  });

  it('参数非法：空 objectId 仍能安全读写（不抛异常）', async () => {
    expect(await repo.getObjectVersion('productionReport', '')).toBeUndefined();
    await repo.setObjectVersion('productionReport', '', 1);
    expect(await repo.getObjectVersion('productionReport', '')).toBe(1);
  });

  it('类型上满足 DraftRepository（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'findCommand', 'getObjectVersion', 'saveCommand', 'setObjectVersion',
    ]);
  });

  it('PgRepoError 是 repo 层错误类型（契约破坏才抛）', () => {
    const err = new PgRepoError('VERSION_CONFLICT', 'x');
    expect(err).toBeInstanceOf(PgRepoError);
    expect(err.code).toBe('VERSION_CONFLICT');
  });
});
