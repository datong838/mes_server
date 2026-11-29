/**
 * master.team.createDraft pg-repo 真库测试。
 *
 * 断言：
 *   ① create 草稿落库，版本为 1，幂等记录可读回
 *   ② 同 (tenant, code) 重复 create 抛 VERSION_CONFLICT
 *   ③ 幂等：同 idempotencyKey 重复 persistDraft 返回同一 receipt（不重复写）
 *   ④ amend 走 CAS 推进版本，过期版本抛 VERSION_CONFLICT
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createMasterTeamCreateDraftPgRepo } from './master.team.createDraft.pg-repo.js';
import type { PersistDraftCommand } from './master.team.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[master.team.createDraft.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_TEAM = 'teamDefinition';
const KIND_IDEM = 'idempotency:master.team.createDraft';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createMasterTeamCreateDraftPgRepo>;

function baseCommand(overrides: Partial<PersistDraftCommand> = {}): PersistDraftCommand {
  return {
    tenantId: TENANT_ID,
    principalId: 'user-1',
    idempotencyKey: 'idem-team-1',
    requestFingerprint: 'f'.repeat(64),
    businessDate: '2025-04-01',
    reason: 'initial draft',
    changeKind: 'create',
    fields: {
      siteId: { id: 'SITE-1', expectedVersion: 1 },
      departmentId: { id: 'DEPT-1', expectedVersion: 1 },
      code: 'TEAM-A',
      name: 'Team A',
    },
    sourceEvidenceRevisionIds: [],
    policyRevisionId: 'POL-1',
    receiptId: 'RCPT-1',
    draftId: 'TEAM-DRAFT-1',
    completedAt: NOW.toISOString(),
    ...overrides,
  };
}

describe('master.team.createDraft pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createMasterTeamCreateDraftPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
        [TENANT_ID, KIND_TEAM, KIND_IDEM],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
      [TENANT_ID, KIND_TEAM, KIND_IDEM],
    );
  });

  it('create 草稿落库，版本为 1，幂等记录可读回', async () => {
    const stored = await repo.persistDraft(baseCommand());
    expect(stored.result).toMatchObject({
      draftId: 'TEAM-DRAFT-1',
      draftVersion: 1,
      changeKind: 'create',
    });
    expect(stored.receipt.commandCode).toBe('master.team.createDraft');
    expect(stored.receipt.resultKind).toBe('draft');

    expect(await repo.getTeamVersion(TENANT_ID, 'TEAM-DRAFT-1')).toBe(1);
    const found = await repo.findTeamByCode(TENANT_ID, 'TEAM-A');
    expect(found).toMatchObject({ objectId: 'TEAM-DRAFT-1', version: 1 });

    const cmd = await repo.findCommand(TENANT_ID, 'idem-team-1');
    expect(cmd?.result.draftId).toBe('TEAM-DRAFT-1');
  });

  it('重复 create 同 draftId 抛 VERSION_CONFLICT', async () => {
    await repo.persistDraft(baseCommand());
    await expect(
      repo.persistDraft(baseCommand({ idempotencyKey: 'idem-team-2', receiptId: 'RCPT-2' })),
    ).rejects.toBeInstanceOf(PgRepoError);
    await expect(
      repo.persistDraft(baseCommand({ idempotencyKey: 'idem-team-3', receiptId: 'RCPT-3' })),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('幂等：同 idempotencyKey 重复提交返回同一 receipt，不重复写', async () => {
    const first = await repo.persistDraft(baseCommand());
    const second = await repo.persistDraft(baseCommand({ receiptId: 'RCPT-OTHER' }));
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result).toEqual(first.result);
    expect(await repo.getTeamVersion(TENANT_ID, 'TEAM-DRAFT-1')).toBe(1);
  });

  it('amend 走 CAS 推进版本；过期版本抛 VERSION_CONFLICT', async () => {
    await repo.persistDraft(baseCommand());

    const amended = await repo.persistDraft(baseCommand({
      idempotencyKey: 'idem-team-amend-1',
      receiptId: 'RCPT-A1',
      changeKind: 'amend',
      target: { id: 'TEAM-DRAFT-1', expectedVersion: 1 },
      fields: {
        siteId: { id: 'SITE-1', expectedVersion: 1 },
        departmentId: { id: 'DEPT-1', expectedVersion: 1 },
        code: 'TEAM-A',
        name: 'Team A (renamed)',
      },
    }));
    expect(amended.result).toMatchObject({ draftVersion: 2, changeKind: 'amend' });
    expect(await repo.getTeamVersion(TENANT_ID, 'TEAM-DRAFT-1')).toBe(2);

    await expect(
      repo.persistDraft(baseCommand({
        idempotencyKey: 'idem-team-amend-2',
        receiptId: 'RCPT-A2',
        changeKind: 'amend',
        target: { id: 'TEAM-DRAFT-1', expectedVersion: 1 },
      })),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('amend 目标不存在抛 TEAM_NOT_FOUND', async () => {
    await expect(
      repo.persistDraft(baseCommand({
        idempotencyKey: 'idem-team-missing',
        receiptId: 'RCPT-M',
        changeKind: 'amend',
        draftId: 'TEAM-MISSING',
        target: { id: 'TEAM-MISSING', expectedVersion: 1 },
      })),
    ).rejects.toMatchObject({ code: 'TEAM_NOT_FOUND' });
  });

  it('类型上满足 TeamMasterDataRepository（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'findCommand',
      'findTeamByCode',
      'getTeamVersion',
      'hasDependencySnapshot',
      'hasPolicyRevision',
      'listAccessibleEvidenceRevisions',
      'persistDraft',
    ]);
  });
});
