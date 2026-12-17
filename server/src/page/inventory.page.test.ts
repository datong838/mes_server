/**
 * inventory.page.test.ts —— 在制结存
 *
 * 两个重点：
 *   ① movementSign() 的每个分支都要对上 `cacu_flow_wlGyStore` 的原始 if 分支
 *      （老实现里符号写错没人发现，就是因为没有单测）
 *   ② 余额并发累加不能丢更新（10 条并发必须精确和，这条老系统靠 UPDLOCK 硬扛）
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import {
  INVENTORY_PAGES, KIND_BALANCE, KIND_MOVEMENT, createInventoryHandlers, movementSign,
} from './inventory.page.js';

const DB = process.env.MES_TEST_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '77777777-7777-4777-8777-77777777a001'; // 2026-12-14：独立租户，避免与其他测试文件共享 tenant 并行时互相清库

let pool: Pool;
let handlers: Map<string, (input: unknown) => Promise<unknown>>;
type Call = (key: string, params?: Record<string, string>, query?: Record<string, string>, body?: unknown) => Promise<unknown>;
const call: Call = (key, params, query, body) =>
  withRequestContext({ tenantId: TENANT, credentialId: 'inv-test' }, () =>
    handlers.get(key)!({ query: query ?? {}, body: body ?? {}, params: params ?? {} }));

const base = {
  sameOperation: true, sameDepartment: true, conversionWorkshop: false,
  jobType: '00', qaState: 0, hasSourcePosition: false,
};

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 8 });
  await pool.query(
    `insert into auth.tenant (tenant_id, name, status) values ($1,'inv-test','active')
     on conflict (tenant_id) do nothing`, [TENANT]);
  handlers = createInventoryHandlers(pool) as unknown as Map<string, (i: unknown) => Promise<unknown>>;
});
beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id=$1 and kind in ($2,$3)', [TENANT, KIND_BALANCE, KIND_MOVEMENT]);
});
afterAll(async () => {
  await pool.query('delete from records_data where tenant_id = $1', [TENANT]);
  await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT]);
  await pool.end();
});

describe('符号规则（对照 cacu_flow_wlGyStore 的 if 分支）', () => {
  it('① 同工序同部门 + 成型 + 合格 → +1', () => {
    expect(movementSign(base).sign).toBe(1);
  });
  it('② 同工序同部门 + 成型 + 报废 → -1', () => {
    expect(movementSign({ ...base, qaState: 2 }).sign).toBe(-1);
  });
  it('③ 同工序同部门 + 非成型 + 合格 → 0（只有成型算产量）', () => {
    expect(movementSign({ ...base, jobType: '01' }).sign).toBe(0);
  });
  it('④ 同工序同部门 + 非成型 + 报废 → -1', () => {
    expect(movementSign({ ...base, jobType: '01', qaState: 2 }).sign).toBe(-1);
  });
  it('⑤ 转制车间 + 成型 + 合格 → 0（转制车间不计库存）', () => {
    expect(movementSign({ ...base, conversionWorkshop: true }).sign).toBe(0);
  });
  it('⑥ 跨工序流转 + 合格 → -1（消耗发出工序）', () => {
    expect(movementSign({ ...base, sameOperation: false }).sign).toBe(-1);
  });
  it('⑦ 跨工序 + 报废 + 内部 → 0（内部报废不减良品）', () => {
    expect(movementSign({ ...base, sameOperation: false, qaState: 2 }).sign).toBe(0);
  });
  it('⑧ 跨工序 + 报废 + 外协 → -1', () => {
    expect(movementSign({ ...base, sameOperation: false, sameDepartment: false, qaState: 2, conversionWorkshop: true }).sign).toBe(-1);
  });
  it('⑨ 同部门调库位 → 0', () => {
    expect(movementSign({ ...base, sameOperation: false, hasSourcePosition: true, sameDepartment: true }).sign).toBe(0);
  });
  it('⑩ 每条规则都带可读理由（不只是数字）', () => {
    expect(movementSign(base).reason).toContain('成型');
    expect(movementSign({ ...base, sameOperation: false }).reason).toContain('流转');
  });
});

describe('余额与变动', () => {
  it('成型产出 +100，流转 -30 → 余额 70', async () => {
    const a = (await call('POST inventory/movements', {}, {}, {
      wldm: 'XD-01-0001', gydm: '25', bmdm: '020101', quantity: 100,
      sameOperation: true, sameDepartment: true, jobType: '00', qaState: 0,
    })) as { sign: number; delta: number; balance: number };
    expect(a.delta).toBe(100);
    expect(a.balance).toBe(100);

    const b = (await call('POST inventory/movements', {}, {}, {
      wldm: 'XD-01-0001', gydm: '25', bmdm: '020101', quantity: 30,
      sameOperation: false, sameDepartment: true, jobType: '00', qaState: 0,
    })) as { delta: number; balance: number };
    expect(b.delta).toBe(-30);
    expect(b.balance).toBe(70);
  });

  it('允许负库存（老库 50.6% 就是负的，语义是欠料）', async () => {
    const r = (await call('POST inventory/movements', {}, {}, {
      wldm: 'XD-01-0002', gydm: '25', bmdm: '020101', quantity: 500,
      sameOperation: false, sameDepartment: true, jobType: '00', qaState: 0,
    })) as { balance: number };
    expect(r.balance).toBe(-500);
  });

  it('符号为 0 时不改余额，但仍留变动记录（可追）', async () => {
    const r = (await call('POST inventory/movements', {}, {}, {
      wldm: 'XD-01-0003', gydm: '25', bmdm: '020101', quantity: 10,
      sameOperation: true, sameDepartment: true, jobType: '01', qaState: 0,
    })) as { sign: number; delta: number; balance: number | null };
    expect(r.sign).toBe(0);
    expect(r.delta).toBe(0);
    expect(r.balance).toBeNull();
    const d = (await call('GET inventory/balance/{}/detail', { '0': `${'XD-01-0003'}#25#020101#-` }, {}, {})) as { total: number };
    expect(d.total).toBe(1);
  });

  it('冲销回退余额，原记录保留（不是删除）', async () => {
    const a = (await call('POST inventory/movements', {}, {}, {
      wldm: 'XD-01-0004', gydm: '25', bmdm: '020101', quantity: 40,
      sameOperation: true, sameDepartment: true, jobType: '00', qaState: 0,
    })) as { movementKey: string; balance: number };
    expect(a.balance).toBe(40);
    const r = (await call('POST inventory/movements/{}/reverse', { '0': a.movementKey }, {}, {})) as { balance: number };
    expect(r.balance).toBe(0);
    // 原记录还在，且标记 reversed
    const rows = await pool.query(
      `select doc->>'reversed' r from records_data where tenant_id=$1 and kind=$2 and key=$3`,
      [TENANT, KIND_MOVEMENT, a.movementKey]);
    expect(rows.rows[0].r).toBe('true');
  });

  it('重复冲销 → 409', async () => {
    const a = (await call('POST inventory/movements', {}, {}, {
      wldm: 'XD-01-0005', gydm: '25', bmdm: '020101', quantity: 5,
      sameOperation: true, sameDepartment: true, jobType: '00', qaState: 0,
    })) as { movementKey: string };
    await call('POST inventory/movements/{}/reverse', { '0': a.movementKey }, {}, {});
    await expect(call('POST inventory/movements/{}/reverse', { '0': a.movementKey }, {}, {}))
      .rejects.toMatchObject({ code: 'ALREADY_REVERSED', status: 409 });
  });

  it('并发 20 条各 +10 → 余额精确 200（不丢更新）', async () => {
    await Promise.all(Array.from({ length: 20 }, () => call('POST inventory/movements', {}, {}, {
      wldm: 'XD-01-CONC', gydm: '25', bmdm: '020101', quantity: 10,
      sameOperation: true, sameDepartment: true, jobType: '00', qaState: 0,
    })));
    const r = (await call('GET inventory/balance', {}, { wldm: 'XD-01-CONC' })) as { items: Array<{ quantity: number }> };
    expect(r.items.length).toBe(1);
    expect(r.items[0].quantity).toBe(200);
  });

  it('数量必须为正（正负由符号决定，拒绝传负数）', async () => {
    await expect(call('POST inventory/movements', {}, {}, {
      wldm: 'X', gydm: '25', quantity: -10,
    })).rejects.toMatchObject({ code: 'INVALID_QTY' });
  });
});
