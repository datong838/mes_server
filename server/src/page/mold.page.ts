/**
 * mold.page.ts —— 模具使用登记 + 使用寿命 + 返修台账
 *
 * 语义来源：`edit_mjsyjl`（模具使用日志）、`edit_modelInOut`（模具出入/返修台账）。
 *
 * 真实数据（决定了只做这两块）：
 *   mjsyjl      6,805 行 ✅ 在用，mjzt 值域：03×4,101 / 08×2,070 / 02×606 / 14×26 / 01×1 / 13×1
 *   modelInOut    169 行 ✅ 在用，inorout **全部为 1**（只记"进"，从未记"出"），fxyy 有"改模"，amount 200
 *   mjqcxx          0 行 ❌ 模具入库单空表，不实现
 *   modelWhjl       0 行 ❌ 模具维护记录空表，不实现
 *
 * 从 `edit_mjsyjl` 读出的语义：
 *   1. **`mjzt='08'` 是"新开一批"**：insert 时若 mjzt='08' 则 `cx = isnull(max(cx),0)+1 where rbdh`，
 *      即同一日报单（rbdh）下同模具的使用批次自增。
 *   2. **`mjzt='03'` 且 `rbdh = mjbh` 是"批次收尾"**：此时不更新常规字段，而是
 *      `update mjsyjl set bz,mjzt,zdr,zdrq where rbdh=@rbdh and mjzt='08'` —— 把该单下所有"使用中"
 *      的行一次性置为结束。这是一个**批量收尾**动作，不是逐行更新。
 *   3. 记录字段：材料代码 cldm、模具编号 mjbh、产出重量 produceWeight、实际膜厚 factMz、
 *      三个工艺参数 cs1OutR/cs2InnerR/cs3Thickness（外径/内径/厚度）、生产班组 scbz、生产设备 scsb。
 *
 * 老系统**没有**的能力（新系统新增）：
 *   - 没有模具寿命累计与预警（produceWeight 只是逐行记录，从没汇总过）
 *   - 返修台账与使用记录**无关联**（modelInOut.mjbh 与 mjsyjl.mjbh 是两套字符串，没有外键）
 *
 * 路由：
 *   POST /api/tnet/molds/{}/usage/start    开始使用（新开一批）
 *   POST /api/tnet/molds/{}/usage/end      批次收尾（把该单下所有使用中置结束）
 *   GET  /api/tnet/molds/{}/usage          使用历史 + 累计产出/寿命
 *   POST /api/tnet/molds/{}/repairs        登记返修（含费用）
 *   GET  /api/tnet/molds/{}/repairs        返修台账
 *   POST /api/tnet/molds/{}/life-policy    设寿命阈值（累计产出重量上限）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface MoldRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const MOLD_PAGES: MoldRouteDef[] = [
  { path: 'molds/{}/usage/start', method: 'POST', kind: 'command' },
  { path: 'molds/{}/usage/end', method: 'POST', kind: 'command' },
  { path: 'molds/{}/usage', method: 'GET', kind: 'query' },
  { path: 'molds/{}/repairs', method: 'POST', kind: 'command' },
  { path: 'molds/{}/repairs', method: 'GET', kind: 'query' },
  { path: 'molds/{}/life-policy', method: 'POST', kind: 'command' },
];

/** 模具使用记录 kind（一模具一批次一条） */
export const KIND_MOLD_USAGE = 'moldUsage';
/** 模具返修记录 */
export const KIND_MOLD_REPAIR = 'moldRepair';
/** 模具寿命策略 */
export const KIND_MOLD_POLICY = 'moldLifePolicy';

/** 老 mjzt 值域（实测），08=使用中 03=已结束，其余为历史遗留状态码，原样承接 */
export const MOLD_USE_STATE = {
  inUse: '08',
  ended: '03',
} as const;

export interface MoldUsageDoc {
  moldCode: string;
  batchNo: number;
  reportNo?: string;
  itemCode?: string;
  startedAt: string;
  endedAt?: string;
  state: string;
  /** 产出重量（老 produceWeight），寿命累计的分母 */
  outputWeightKg: number;
  /** 实际膜厚（老 factMz） */
  actualCoatingUm?: number;
  params?: { outerDiameter?: string; innerDiameter?: string; thickness?: string };
  teamCode?: string;
  equipmentCode?: string;
  remark?: string;
  version: string;
  _history: Array<Record<string, unknown>>;
}

export interface MoldRepairDoc {
  repairNo: string;
  moldCode: string;
  occurredOn: string;
  /** 进出方向（老 inorout，实测全为 1=进厂维修） */
  direction: number;
  reason?: string;
  finishedOn?: string;
  amount: number;
  customerCode?: string;
  handlerCode?: string;
  remark?: string;
  version: string;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown };
  return (i?.body ?? {}) as Record<string, unknown>;
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

function num(v: unknown, def = 0): number {
  if (v === null || v === undefined || v === '') return def;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw pageFail('INVALID_NUMBER', `不是合法数字：${String(v)}`, 400);
  return n;
}

function usageKey(moldCode: string, batchNo: number): string {
  return `${moldCode}#${batchNo}`;
}

export function createMoldHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 开始使用：新开一批（对应老 insert 时 mjzt='08' 且 cx=max+1） ──────────
  routes.set('POST molds/{}/usage/start', async (input) => {
    const moldCode = need(paramsOf(input)['0'], 'moldCode');
    const b = bodyOf(input);
    const store = storeOf();
    // 幂等护栏：同一模具不允许两条"使用中"
    const open = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and doc->>'moldCode'=$3 and doc->>'state'=$4
        limit 1`,
      [currentTenantId(), KIND_MOLD_USAGE, moldCode, MOLD_USE_STATE.inUse],
    );
    if (open.rowCount) {
      throw pageFail('ALREADY_IN_USE',
        `模具 ${moldCode} 已在批次 ${open.rows[0].doc.batchNo} 使用中，需先收尾`, 409);
    }
    const maxRow = await pool.query(
      `select coalesce(max((doc->>'batchNo')::int),0) m from records_data
        where tenant_id=$1 and kind=$2 and doc->>'moldCode'=$3`,
      [currentTenantId(), KIND_MOLD_USAGE, moldCode],
    );
    const batchNo = Number(maxRow.rows[0].m) + 1;
    const startedAt = str(b.startedAt) ?? new Date().toISOString();
    const doc: MoldUsageDoc = {
      moldCode,
      batchNo,
      reportNo: str(b.reportNo),
      itemCode: str(b.itemCode),
      startedAt,
      state: MOLD_USE_STATE.inUse,
      outputWeightKg: num(b.outputWeightKg),
      actualCoatingUm: b.actualCoatingUm === undefined ? undefined : num(b.actualCoatingUm),
      params: {
        outerDiameter: str((b.params as Record<string, unknown>)?.outerDiameter),
        innerDiameter: str((b.params as Record<string, unknown>)?.innerDiameter),
        thickness: str((b.params as Record<string, unknown>)?.thickness),
      },
      teamCode: str(b.teamCode),
      equipmentCode: str(b.equipmentCode),
      remark: str(b.remark),
      version: '1',
      _history: [{ at: new Date().toISOString(), action: 'start', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_MOLD_USAGE, usageKey(moldCode, batchNo), doc);
    return { moldCode, batchNo, state: doc.state, version: v, startedAt };
  });

  // ── 批次收尾：把该模具下所有"使用中"一次置结束（对应老 mjzt='03' 的批量 update） ──
  routes.set('POST molds/{}/usage/end', async (input) => {
    const moldCode = need(paramsOf(input)['0'], 'moldCode');
    const b = bodyOf(input);
    const store = storeOf();
    const rows = await pool.query(
      `select key, doc, version from records_data
        where tenant_id=$1 and kind=$2 and doc->>'moldCode'=$3 and doc->>'state'=$4`,
      [currentTenantId(), KIND_MOLD_USAGE, moldCode, MOLD_USE_STATE.inUse],
    );
    if (!rows.rowCount) {
      throw pageFail('NOT_IN_USE', `模具 ${moldCode} 当前没有使用中的批次`, 409);
    }
    const endedAt = str(b.endedAt) ?? new Date().toISOString();
    const addWeight = num(b.outputWeightKg, 0);
    const closed: number[] = [];
    for (const r of rows.rows) {
      const d = r.doc as MoldUsageDoc;
      const nextVersion = String(Number(d.version ?? r.version) + 1);
      const up = await store.patch<MoldUsageDoc>(KIND_MOLD_USAGE, r.key, String(d.version ?? r.version), (cur) => ({
        ...cur,
        state: MOLD_USE_STATE.ended,
        endedAt,
        outputWeightKg: cur.outputWeightKg + addWeight,
        version: nextVersion,
        remark: str(b.remark) ?? cur.remark,
        _history: [...(cur._history ?? []), {
          at: new Date().toISOString(), action: 'end', by: currentTenantId(),
          addedWeightKg: addWeight,
        }],
      }));
      if (up) closed.push(d.batchNo);
    }
    return { moldCode, closedBatches: closed, endedAt, addedWeightKg: addWeight };
  });

  // ── 使用历史 + 寿命累计（新能力：老系统只逐行记 produceWeight，从不汇总） ──
  routes.set('GET molds/{}/usage', async (input) => {
    const moldCode = need(paramsOf(input)['0'], 'moldCode');
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and doc->>'moldCode'=$3
        order by (doc->>'batchNo')::int`,
      [currentTenantId(), KIND_MOLD_USAGE, moldCode],
    );
    const items = r.rows.map((x) => ({ key: x.key as string, ...(x.doc as unknown as Record<string, unknown>) })) as Array<Record<string, unknown>>;
    const totalWeight = items.reduce((s, d) => s + Number(d.outputWeightKg ?? 0), 0);
    const inUse = items.find((d) => d.state === MOLD_USE_STATE.inUse) ?? null;
    const pol = await pool.query(
      `select doc from records_data where tenant_id=$1 and kind=$2 and key=$3`,
      [currentTenantId(), KIND_MOLD_POLICY, moldCode],
    );
    const limit = pol.rowCount ? Number((pol.rows[0].doc as { maxOutputWeightKg?: number }).maxOutputWeightKg ?? 0) : 0;
    return {
      moldCode,
      batchCount: items.length,
      inUseBatch: inUse ? inUse.batchNo : null,
      totalOutputWeightKg: Math.round(totalWeight * 1000) / 1000,
      lifeLimitKg: limit || null,
      remainingKg: limit ? Math.round((limit - totalWeight) * 1000) / 1000 : null,
      lifeUsedRatio: limit ? Math.round((totalWeight / limit) * 10000) / 10000 : null,
      items,
    };
  });

  // ── 返修登记（对应 edit_modelInOut 的 add；老系统只有 add/upe/del 三个纯 CRUD 动作） ──
  routes.set('POST molds/{}/repairs', async (input) => {
    const moldCode = need(paramsOf(input)['0'], 'moldCode');
    const b = bodyOf(input);
    const repairNo = need(str(b.repairNo), 'repairNo');
    const occurredOn = need(str(b.occurredOn), 'occurredOn');
    const store = storeOf();
    const key = `${moldCode}#${repairNo}`;
    if (await store.has(KIND_MOLD_REPAIR, key)) {
      throw pageFail('ALREADY_EXISTS', `返修单 ${repairNo}（模具 ${moldCode}）已存在`, 409);
    }
    const doc: MoldRepairDoc = {
      repairNo, moldCode, occurredOn,
      direction: num(b.direction, 1),
      reason: str(b.reason),
      finishedOn: str(b.finishedOn),
      amount: Math.round(num(b.amount) * 100) / 100,
      customerCode: str(b.customerCode),
      handlerCode: str(b.handlerCode),
      remark: str(b.remark),
      version: '1',
    };
    const v = await store.insert(KIND_MOLD_REPAIR, key, doc);
    return { moldCode, repairNo, amount: doc.amount, direction: doc.direction, version: v };
  });

  routes.set('GET molds/{}/repairs', async (input) => {
    const moldCode = need(paramsOf(input)['0'], 'moldCode');
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and doc->>'moldCode'=$3
        order by doc->>'occurredOn' desc`,
      [currentTenantId(), KIND_MOLD_REPAIR, moldCode],
    );
    const items = r.rows.map((x) => ({ key: x.key as string, ...(x.doc as unknown as Record<string, unknown>) })) as Array<Record<string, unknown>>;
    const total = items.reduce((s, d) => s + Number(d.amount ?? 0), 0);
    return { moldCode, count: items.length, totalAmount: Math.round(total * 100) / 100, items };
  });

  // ── 寿命阈值（新能力） ──
  routes.set('POST molds/{}/life-policy', async (input) => {
    const moldCode = need(paramsOf(input)['0'], 'moldCode');
    const b = bodyOf(input);
    const limit = num(b.maxOutputWeightKg);
    if (limit <= 0) throw pageFail('INVALID_LIMIT', 'maxOutputWeightKg 必须大于 0', 400);
    const store = storeOf();
    const cur = await store.get<{ maxOutputWeightKg: number; version: string }>(KIND_MOLD_POLICY, moldCode);
    if (cur) {
      const next = String(Number(cur.doc.version) + 1);
      const up = await store.patch<{ maxOutputWeightKg: number; version: string }>(
        KIND_MOLD_POLICY, moldCode, cur.doc.version,
        (d) => ({ ...d, maxOutputWeightKg: limit, version: next }),
      );
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      return { moldCode, maxOutputWeightKg: limit, version: Number(next) };
    }
    const v = await store.insert(KIND_MOLD_POLICY, moldCode, { moldCode, maxOutputWeightKg: limit, version: '1' });
    return { moldCode, maxOutputWeightKg: limit, version: v };
  });

  return routes;
}
