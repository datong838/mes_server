/**
 * inventory.page.ts —— 在制结存（库存变动 + 余额）
 *
 * 语义来源：`cacu_flow_wlGyStore`（352 行，2024-12-29 最后修改）**逐行读出来的符号规则**，
 * 不是猜的。老系统把规则写成 6 层嵌套 if，且在过程注释里明说：
 *   「只有成型工序才增加库存；如果是跨部门调拨，接收工序必须不同。转制车间不计算库存」
 *   「只计算成型工序作为库存，对于车间内其他工序的产量就没有库存了」
 *
 * 这解释了为什么老库 wlGyStore 有 **50.6% 的负数量**（3,977/7,867）：
 * 流转工序只有消耗没有产出，负数是在制欠料，不是数据错误。
 * 所以新实现**不禁止负库存**，而是把"为什么负"用 reason 记录下来。
 *
 * 与老实现的区别（不照抄）：
 *   · 老：350 行过程里 6 层嵌套算符号，符号错了没人发现
 *   · 新：符号抽成纯函数 `movementSign()`，可单测；余额用原子 upsert 避免并发丢更新
 *
 * 路由：
 *   POST /api/tnet/inventory/movements                  记一条变动（算符号并累加余额）
 *   POST /api/tnet/inventory/movements/{key}/reverse    冲销（写反向变动，不删原记录）
 *   GET  /api/tnet/inventory/balance?wldm&gydm&bmdm     查余额
 *   GET  /api/tnet/inventory/balance/{key}/detail       查该结存的变动明细
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface InvRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const INVENTORY_PAGES: InvRouteDef[] = [
  { path: 'inventory/movements', method: 'POST', kind: 'command' },
  { path: 'inventory/movements/{}/reverse', method: 'POST', kind: 'command' },
  { path: 'inventory/balance', method: 'GET', kind: 'query' },
  { path: 'inventory/balance/{}/detail', method: 'GET', kind: 'query' },
];

export const KIND_MOVEMENT = 'inventoryMovement';
export const KIND_BALANCE = 'inventoryBalance';

/** 工序/部门/作业类型 → 符号。直接对应 cacu_flow_wlGyStore 的 @xs 分支。 */
export interface SignInput {
  /** 产出工序 == 投入工序（同工序内作业） */
  sameOperation: boolean;
  /** 产出部门 == 投入部门 */
  sameDepartment: boolean;
  /** 是否转制车间（部门代码 '1'，老系统里不计算库存） */
  conversionWorkshop: boolean;
  /** 作业类型 '00' = 成型（只有成型才算产量入库） */
  jobType: string;
  /** 质量状态 0 合格 / 1 返工 / 2 报废 */
  qaState: number;
  /** 是否有来源库位（调库位不算库存） */
  hasSourcePosition: boolean;
}

/**
 * 库存变动符号（-1 减少 / 0 不动 / +1 增加）。
 * 逐条对应老过程的注释与分支，顺序也保持一致（便于与源码对照）。
 */
export function movementSign(i: SignInput): { sign: -1 | 0 | 1; reason: string } {
  // ① 同工序同部门，或任一方是转制车间（'1'）→ 进入"产量/流转"判断
  const inMainBranch = (i.sameOperation && i.sameDepartment) || i.conversionWorkshop;

  if (inMainBranch) {
    if (i.sameOperation && i.sameDepartment) {
      if (i.jobType === '00') {
        // 成型工序产量：转制车间不计
        if (!i.conversionWorkshop) {
          // 报废（本道发生）不增加产量，反而扣减
          return i.qaState === 2 ? { sign: -1, reason: '成型工序报废，扣减产量' } : { sign: 1, reason: '成型工序产出' };
        }
        return { sign: 0, reason: '转制车间不计算库存' };
      }
      // 非成型工序：报废扣减，其余不动
      return i.qaState === 2 ? { sign: -1, reason: '非成型工序报废，减少发出部门' } : { sign: 0, reason: '非成型工序，不计库存' };
    }
    // 任一方为转制车间：只算发出方
    return i.qaState === 2 ? { sign: -1, reason: '转制车间报废，减少发出方' } : { sign: -1, reason: '跨部门流转（转制车间口径）' };
  }

  // ② 跨工序/跨部门流转
  let sign: -1 | 0 | 1;
  let reason: string;
  if (i.qaState !== 2) {
    sign = -1;
    reason = '流转消耗发出工序库存';
  } else if (!i.conversionWorkshop) {
    // 内部流转的报废不减少良品库存；外协的需要
    sign = 0;
    reason = '内部流转报废，不减良品库存';
  } else {
    sign = -1;
    reason = '外协报废，减少发出工序库存';
  }
  // 转制车间成型工序的流转也不算
  if (i.conversionWorkshop && i.jobType === '00') {
    return { sign: 0, reason: '转制车间成型流转，不计库存' };
  }

  // ③ 调换库位（同部门且有来源库位）不算库存
  if (i.hasSourcePosition && i.sameDepartment) {
    return { sign: 0, reason: '同部门调换库位，不计库存' };
  }
  return { sign, reason };
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = asPageInput(input).body;
  if (b === null || typeof b !== 'object' || Array.isArray(b)) {
    throw pageFail('INVALID_BODY', 'body 必须是 JSON 对象', 400);
  }
  return b as Record<string, unknown>;
}
function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> }).params ?? {};
}
function need(v: unknown, f: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少 ${f}`, 400);
  return s;
}

/** 结存键：物料 + 工序 + 部门 + 型材号（老 wlGyStore 的三键 + 部门，避免跨部门串账） */
function balanceKey(wldm: string, gydm: string, bmdm: string, pmno: string) {
  return `${wldm}#${gydm}#${bmdm}#${pmno || '-'}`;
}

export function createInventoryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  /** 原子增减余额：不读-改-写（并发下会丢更新），直接 jsonb 表达式累加。 */
  const applyDelta = async (bkey: string, delta: number, meta: Record<string, unknown>) => {
    const tenant = currentTenantId();
    const r = await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1, $2, $3,
               jsonb_build_object('quantity', $4::numeric, 'wldm',$5::text,'gydm',$6::text,'bmdm',$7::text,'pmno',$8::text),
               1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       on conflict (tenant_id, kind, key) do update
          set doc = jsonb_set(records_data.doc, '{quantity}',
                        to_jsonb(coalesce((records_data.doc->>'quantity')::numeric,0) + $4::numeric)),
              version = records_data.version + 1,
              updated_at = CURRENT_TIMESTAMP
       returning coalesce((doc->>'quantity')::numeric, 0)::text as q, version::text as v`,
      [tenant, KIND_BALANCE, bkey, delta,
        meta.wldm, meta.gydm, meta.bmdm, (meta.pmno as string) ?? ''],
    );
    return { quantity: Number(r.rows[0].q), version: Number(r.rows[0].v) };
  };

  // ── 记一条变动 ──────────────────────────────────────────────
  routes.set('POST inventory/movements', async (input) => {
    const b = bodyOf(input);
    const wldm = need(b.wldm, 'wldm');
    const gydm = need(b.gydm, 'gydm');
    const bmdm = str(b.bmdm) ?? 'default';
    const pmno = str(b.pmno) ?? '';
    const quantity = typeof b.quantity === 'number' ? b.quantity : NaN;
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw pageFail('INVALID_QTY', 'quantity 必须是正数（正负由符号规则决定）', 400);
    }
    const signInput: SignInput = {
      sameOperation: b.sameOperation !== false,
      sameDepartment: b.sameDepartment !== false,
      conversionWorkshop: b.conversionWorkshop === true,
      jobType: str(b.jobType) ?? '00',
      qaState: typeof b.qaState === 'number' ? b.qaState : 0,
      hasSourcePosition: Boolean(str(b.sourcePosition)),
    };
    const { sign, reason } = movementSign(signInput);
    const delta = sign * quantity;
    const bkey = balanceKey(wldm, gydm, bmdm, pmno);

    const store = storeOf();
    const mvKey = `${bkey}#${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    if (sign !== 0) await applyDelta(bkey, delta, { wldm, gydm, bmdm, pmno });
    const bal = sign !== 0
      ? Number((await store.get<{ quantity: number }>(KIND_BALANCE, bkey))?.doc.quantity ?? 0)
      : null;

    await store.insert(KIND_MOVEMENT, mvKey, {
      balanceKey: bkey, wldm, gydm, bmdm, pmno,
      quantity, sign, delta, reason,
      refKind: str(b.refKind), refKey: str(b.refKey),
      signInput, version: '1',
    });

    return { movementKey: mvKey, balanceKey: bkey, sign, delta, reason, balance: bal };
  });

  // ── 冲销：写反向变动，不删原记录 ──────────────────────────────
  routes.set('POST inventory/movements/{}/reverse', async (input) => {
    const mvKey = need(paramsOf(input)['0'], 'movementKey');
    const store = storeOf();
    interface MvDoc {
      balanceKey: string; delta: number; wldm: string; gydm: string; bmdm: string; pmno: string;
      reversed?: boolean; version?: string;
    }
    const mv = await store.get<MvDoc>(KIND_MOVEMENT, mvKey);
    if (!mv) throw pageFail('NOT_FOUND', `变动 ${mvKey} 不存在`, 404);
    if (mv.doc.reversed) throw pageFail('ALREADY_REVERSED', '该变动已冲销', 409);
    if (mv.doc.delta !== 0) {
      await applyDelta(mv.doc.balanceKey, -mv.doc.delta, mv.doc as unknown as Record<string, unknown>);
    }
    await store.patch<MvDoc>(KIND_MOVEMENT, mvKey, String(mv.doc.version ?? '1'),
      (d) => ({ ...d, reversed: true, version: '2' }));
    const after = await store.get<{ quantity: number }>(KIND_BALANCE, mv.doc.balanceKey);
    return { movementKey: mvKey, reversed: true, balance: Number(after?.doc.quantity ?? 0) };
  });

  // ── 查余额 ─────────────────────────────────────────────────
  routes.set('GET inventory/balance', async (input) => {
    const { query } = asPageInput(input);
    const tenant = currentTenantId();
    const where = ['tenant_id = $1', 'kind = $2'];
    const args: unknown[] = [tenant, KIND_BALANCE];
    for (const [f, v] of [['wldm', query?.wldm], ['gydm', query?.gydm], ['bmdm', query?.bmdm], ['pmno', query?.pmno]] as const) {
      if (!v) continue;
      args.push(v);
      where.push(`doc->>'${f}' = $${args.length}`);
    }
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${where.join(' and ')} order by key limit 200`, args);
    return {
      items: r.rows.map((x) => ({
        balanceKey: x.key,
        wldm: x.doc.wldm, gydm: x.doc.gydm, bmdm: x.doc.bmdm, pmno: x.doc.pmno,
        quantity: Number(x.doc.quantity ?? 0),
      })),
      total: r.rowCount,
    };
  });

  // ── 变动明细 ───────────────────────────────────────────────
  routes.set('GET inventory/balance/{}/detail', async (input) => {
    const bkey = need(paramsOf(input)['0'], 'balanceKey');
    const tenant = currentTenantId();
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and doc->>'balanceKey'=$3
        order by created_at desc limit 200`, [tenant, KIND_MOVEMENT, bkey]);
    return {
      balanceKey: bkey,
      items: r.rows.map((x) => ({ key: x.key, ...x.doc })),
      total: r.rowCount,
    };
  });

  return routes;
}
