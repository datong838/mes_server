/**
 * delegation.grantLimited.pg-repo.test.ts —— 委托授予（受限）真库测试。
 *
 * 断言：
 *   ① ceiling 注册 → 读回往返；重复注册抛 RECORD_ALREADY_EXISTS（唯一约束防重复授权）
 *   ② 幂等记录 put → get 往返（K1 按 api 分）
 *   ③ delegation put → list 往返（K1 整条 replace）
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createDelegationGrantLimitedPgRepo } from './delegation.grantLimited.pg-repo.js';
import type {
  CeilingRecord,
  DelegationRecord,
  GrantLimitedRequest,
  GrantLimitedResponse,
  IdempotencyRecord,
} from './delegation.grantLimited.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[delegation.grantLimited.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_CEILING = 'delegationCeiling';
const KIND_DELEGATION = 'delegation:delegation.grantLimited';
const KIND_IDEM = 'idempotency:delegation.grantLimited';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createDelegationGrantLimitedPgRepo>;

function makeCeiling(id: string): CeilingRecord {
  return {
    sourceAssignmentRevisionId: id,
    entries: [{ entryType: 'operation', targetId: 'OP-1' }],
    validFrom: '2025-04-01T00:00:00.000Z',
    validUntil: '2025-04-02T00:00:00.000Z',
  };
}

function makeRequest(idemKey: string): GrantLimitedRequest {
  return {
    schemaVersion: 'u21-authority-lifecycle.design.1',
    idempotencyKey: idemKey,
    businessDate: '2025-04-01',
    reason: 'shift handover',
    sourceContext: { documentKind: 'assignment', documentId: 'AS-1', revision: 1 },
    grantorAssignmentControl: { value: 'CTRL-1', observedAt: '2025-04-01T00:00:00.000Z' },
    sourceAssignmentRevisionId: 'ASR-1',
    grantee: { value: 'USER-1', observedAt: '2025-04-01T00:00:00.000Z' },
    policyRevision: { value: 'POL-1', observedAt: '2025-04-01T00:00:00.000Z' },
    scope: { siteId: 'SITE-1', areaIds: ['AREA-1'] },
    allowedEntries: [{ entryType: 'operation', targetId: 'OP-1' }],
    validFrom: '2025-04-01T00:00:00.000Z',
    validUntil: '2025-04-02T00:00:00.000Z',
    authority: { authorityKind: 'assignment', authorityId: 'AS-1' },
    sourceCeiling: { documentKind: 'ceiling', documentId: 'CEIL-1', revision: 1 },
  };
}

function makeResponse(receiptId: string): GrantLimitedResponse {
  return {
    schemaVersion: 'u21-authority-lifecycle.design.1',
    receiptId,
    completedAt: '2025-04-01T00:00:00.000Z',
    result: {
      created: [{ kind: 'delegation', id: 'DLG-1' }],
      changedControls: [],
      eventIds: [],
      invalidationTaskIds: [],
      decisionUsed: { documentKind: 'policy', documentId: 'POL-1', revision: 1 },
      businessFactsReversed: false,
      externalEffectsExecuted: false,
    },
  };
}

describe('delegation.grantLimited pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createDelegationGrantLimitedPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
        [TENANT_ID, KIND_CEILING, KIND_DELEGATION, KIND_IDEM],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
      [TENANT_ID, KIND_CEILING, KIND_DELEGATION, KIND_IDEM],
    );
  });

  it('registerCeiling → getCeiling 往返', async () => {
    const ceiling = makeCeiling('ASR-1');
    await repo.registerCeiling(ceiling);
    expect(await repo.getCeiling('ASR-1')).toEqual(ceiling);
    expect(await repo.getCeiling('ASR-none')).toBeUndefined();
  });

  it('registerCeiling 重复注册抛 RECORD_ALREADY_EXISTS（唯一约束防重复授权）', async () => {
    await repo.registerCeiling(makeCeiling('ASR-2'));
    await expect(repo.registerCeiling(makeCeiling('ASR-2'))).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.registerCeiling(makeCeiling('ASR-2'))).rejects.toMatchObject({
      code: 'RECORD_ALREADY_EXISTS',
    });
  });

  it('registerCeiling 参数非法（空 sourceAssignmentRevisionId）抛 REPO_KEY_UNRESOLVED', async () => {
    const bad = { ...makeCeiling(''), sourceAssignmentRevisionId: '' };
    await expect(repo.registerCeiling(bad)).rejects.toMatchObject({
      code: 'REPO_KEY_UNRESOLVED',
    });
  });

  it('幂等记录：put → get 往返（K1 按 api 分）', async () => {
    const record: IdempotencyRecord = {
      requestHash: 'f'.repeat(64),
      response: makeResponse('RCPT-1'),
    };
    await repo.putIdempotency('idem-dlg-1', record);
    expect(await repo.getIdempotency('idem-dlg-1')).toEqual(record);
    expect(await repo.getIdempotency('idem-none')).toBeUndefined();
  });

  it('幂等记录：重复 put 覆盖（整条 replace，不抛错）', async () => {
    const first: IdempotencyRecord = {
      requestHash: 'a'.repeat(64),
      response: makeResponse('RCPT-1'),
    };
    const second: IdempotencyRecord = {
      requestHash: 'b'.repeat(64),
      response: makeResponse('RCPT-2'),
    };
    await repo.putIdempotency('idem-dlg-2', first);
    await repo.putIdempotency('idem-dlg-2', second);
    expect(await repo.getIdempotency('idem-dlg-2')).toEqual(second);
  });

  it('putDelegation → listDelegations 往返', async () => {
    const record: DelegationRecord = {
      id: 'DLG-1',
      request: makeRequest('idem-dlg-3'),
      grantedAt: '2025-04-01T00:00:00.000Z',
    };
    await repo.putDelegation(record);
    const list = await repo.listDelegations();
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual(record);
  });

  it('putDelegation 参数非法（空 id）抛 REPO_KEY_UNRESOLVED', async () => {
    const bad: DelegationRecord = {
      id: '',
      request: makeRequest('idem-dlg-4'),
      grantedAt: '2025-04-01T00:00:00.000Z',
    };
    await expect(repo.putDelegation(bad)).rejects.toMatchObject({
      code: 'REPO_KEY_UNRESOLVED',
    });
  });

  it('类型上满足 GrantLimitedRepo（definePgRepo 的编译期约束）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'getCeiling', 'getIdempotency', 'listDelegations', 'putDelegation',
      'putIdempotency', 'registerCeiling',
    ]);
  });
});
