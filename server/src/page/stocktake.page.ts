/**
 * stocktake.page.ts —— 材料盘点（草稿 → 录实盘 → 过账）
 *
 * 语义来源：`edit_clqcpdb`（盘点单头+明细）、`edit_clqcpdbnr`（明细并写 `wlGyStore`）。
 * 真实数据：`clpdbml` **2,557 行**（材料级汇总）/ `clpdbnr` **3,194 行**（批次级明细）。
 *
 * 从老数据读出的结构：
 *   `clpdbml`  键 = (kjqj 会计期间, bmdm 部门, cldm 材料)
 *              字段：sjkcsl 实际库存数量 / hssl 换算数量 / wkpsl 未开票数量 / price / amount
 *                    bykcgrsl 上月库存购入数量 / bykcgrje 上月购入金额（期间对比用）
 *   `clpdbnr`  批次级：ph 批号 / gydm 工序 / storePos 库位 / qaState 质检状态 / rkrq 入库日期
 *              同一期间同一材料的明细行（`clpdbnr` 3,194 > `clpdbml` 2,557，因为拆了批次）
 *
 * 新系统做法（老系统没有的部分标注为新增）：
 *   - **账面量不抄老表，从在制结存实时算**：按 (部门, 物料) 汇总 `inventoryBalance` 的所有工序桶。
 *     老系统是"期末跑一次批处理生成快照"，新系统按需实时算，避免快照与实账脱节。
 *   - **过账才动车**：`post` 默认只出差异报表；`adjustStock:true` 才按差异调整结存（老 `edit_clqcpdbnr` 会直接写 wlGyStore，无二次确认）。
 *   - 差异超过阈值需显式确认（`allowLargeVariance`），防止手滑把 100 写成 1000。
 *
 * 路由：
 *   POST /api/tnet/stocktakes/draft         建盘点单（带出账面量）
 *   POST /api/tnet/stocktakes/{}/count      录入实盘数量
 *   POST /api/tnet/stocktakes/{}/post       过账（出差异；可选调库存）
 *   GET  /api/tnet/stocktakes/{}            查盘点单
 *   GET  /api/tnet/stocktakes               列表
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface StocktakeRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const STOCKTAKE_PAGES: StocktakeRouteDef[] = [
  { path: 'stocktakes/draft', method: 'POST', kind: 'command' },
  { path: 'stocktakes/{}/count', method: 'POST', kind: 'command' },
  { path: 'stocktakes/{}/post', method: 'POST', kind: 'command' },
  { path: 'stocktakes/{}', method: 'GET', kind: 'query' },
  { path: 'stocktakes', method: 'GET', kind: 'query' },
];

export const KIND_STOCKTAKE = 'stocktake';

/** 差异率超过这个值需要显式 allowLargeVariance（默认 30%） */
export const LARGE_VARIANCE_RATIO = 0.3;

export interface StocktakeLine {
  lineNo: number;
  itemCode: string;
  /** 账面量（从在制结存汇总；不是抄的） */
  bookQty: number;
  /** 实盘量（未录入为 null） */
  countedQty: number | null;
  /** 差异 = 实盘 - 账面 */
  variance?: number;
  /** 结存桶明细（工序→数量），过账调整时用 */
  buckets?: Array<{ key: string; qty: number }>;
  remark?: string;
}

export interface StocktakeDoc {
  stocktakeNo: string;
  periodNo: string;
  departmentCode: string;
  countedOn: string;
  status: 'draft' | 'counted' | 'posted';
  version: string;
  lines: StocktakeLine[];
  varianceSummary?: { lines: number; positive: number; negative: number; netQty: number };
  adjustments?: Array<Record<string, unknown>>;
  _history: Array<Record<string, unknown>>;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}
function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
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

export function createStocktakeHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('POST stocktakes/draft', async (input) => {
    const b = bodyOf(input);
    const stocktakeNo = need(str(b.stocktakeNo), 'stocktakeNo');
    const periodNo = need(str(b.periodNo), 'periodNo');
    const departmentCode = need(str(b.departmentCode), 'departmentCode');
    const countedOn = str(b.countedOn) ?? new Date().toISOString().slice(0, 10);
    const only = Array.isArray(b.itemCodes) ? (b.itemCodes as unknown[]).map(String) : null;

    // 账面量：按 (部门, 物料) 汇总在制结存的所有工序桶
    const r = await pool.query(
      `select split_part(key,'#',1) item,
              jsonb_agg(jsonb_build_object('key', key,
                        'qty', coalesce((doc->>'quantity')::numeric, 0)) order by key) buckets,
              sum(coalesce((doc->>'quantity')::numeric, 0)) qty
         from records_data
        where tenant_id=$1 and kind='inventoryBalance'
          and split_part(key,'#',3) = $2
          and ($3::text[] is null or split_part(key,'#',1) = any($3))
        group by 1
        order by 1`,
      [currentTenantId(), departmentCode, only]);
    if (!r.rowCount) {
      throw pageFail('NO_BALANCE',
        `部门 ${departmentCode} 没有在制结存记录，无法生成盘点单（先做报工/入库产生结存）`, 409);
    }

    const store = storeOf();
    if (await store.has(KIND_STOCKTAKE, stocktakeNo)) {
      throw pageFail('ALREADY_EXISTS', `盘点单 ${stocktakeNo} 已存在`, 409);
    }
    const lines: StocktakeLine[] = r.rows.map((x, idx) => ({
      lineNo: idx + 1,
      itemCode: String(x.item),
      bookQty: Number(x.qty),
      countedQty: null,
      buckets: (x.buckets as Array<{ key: string; qty: number }>).map((k) => ({
        key: k.key, qty: Number(k.qty),
      })),
    }));
    const doc: StocktakeDoc = {
      stocktakeNo, periodNo, departmentCode, countedOn,
      status: 'draft', version: '1', lines,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId(), lineCount: lines.length }],
    };
    const v = await store.insert(KIND_STOCKTAKE, stocktakeNo, doc);
    return { stocktakeNo, status: 'draft', version: v, lineCount: lines.length };
  });

  routes.set('POST stocktakes/{}/count', async (input) => {
    const stocktakeNo = need(paramsOf(input)['0'], 'stocktakeNo');
    const b = bodyOf(input);
    const counts = Array.isArray(b.counts) ? (b.counts as Record<string, unknown>[]) : [];
    if (!counts.length) throw pageFail('EMPTY_COUNTS', 'counts 不能为空', 400);
    const store = storeOf();
    const cur = await store.get<StocktakeDoc>(KIND_STOCKTAKE, stocktakeNo);
    if (!cur) throw pageFail('NOT_FOUND', `盘点单 ${stocktakeNo} 不存在`, 404);
    if (cur.doc.status === 'posted') {
      throw pageFail('INVALID_TRANSITION', '盘点单已过账，不能再录数', 409);
    }

    const byLine = new Map<number, Record<string, unknown>>();
    for (const c of counts) {
      const ln = num(c.lineNo);
      if (!cur.doc.lines.some((l) => l.lineNo === ln)) {
        throw pageFail('LINE_NOT_FOUND', `盘点单 ${stocktakeNo} 无第 ${ln} 行`, 404);
      }
      const q = num(c.countedQty, NaN);
      if (!Number.isFinite(q) || q < 0) {
        throw pageFail('INVALID_QTY', `第 ${ln} 行实盘量必须是非负数字`, 400);
      }
      byLine.set(ln, c);
    }

    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<StocktakeDoc>(KIND_STOCKTAKE, stocktakeNo, cur.doc.version, (d) => {
      const lines = d.lines.map((l) => {
        const c = byLine.get(l.lineNo);
        if (!c) return l;
        const countedQty = num(c.countedQty);
        return {
          ...l, countedQty,
          variance: Math.round((countedQty - l.bookQty) * 1000) / 1000,
          remark: str(c.remark) ?? l.remark,
        };
      });
      const counted = lines.filter((l) => l.countedQty !== null).length;
      return {
        ...d, lines,
        status: counted === lines.length ? 'counted' : d.status,
        version: next,
        _history: [...d._history, {
          at: new Date().toISOString(), action: 'count',
          by: currentTenantId(), lines: byLine.size, countedTotal: counted,
        }],
      };
    });
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    const counted = up.lines.filter((l) => l.countedQty !== null).length;
    return { stocktakeNo, status: up.status, version: Number(next), countedLines: counted, totalLines: up.lines.length };
  });

  routes.set('POST stocktakes/{}/post', async (input) => {
    const stocktakeNo = need(paramsOf(input)['0'], 'stocktakeNo');
    const b = bodyOf(input);
    const adjustStock = b.adjustStock === true;
    const allowLarge = b.allowLargeVariance === true;
    // 2026-12-05：过账 = 结存调整 + 差异流水 + 单据 CAS，原无事务且补偿在前；
    // 并发两次过账会把差异重复调一遍。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<StocktakeDoc>(KIND_STOCKTAKE, stocktakeNo);
    if (!cur) throw pageFail('NOT_FOUND', `盘点单 ${stocktakeNo} 不存在`, 404);
    if (cur.doc.status === 'posted') throw pageFail('INVALID_TRANSITION', '已过账', 409);
    const unCounted = cur.doc.lines.filter((l) => l.countedQty === null);
    if (unCounted.length) {
      throw pageFail('UNCOUNTED_LINES',
        `还有 ${unCounted.length} 行未录实盘（行号 ${unCounted.slice(0, 5).map((l) => l.lineNo).join(',')}…），不能过账`, 409);
    }

    // 差异汇总 + 大额差异拦截
    let positive = 0; let negative = 0; let net = 0;
    const big: Array<{ lineNo: number; itemCode: string; bookQty: number; countedQty: number; ratio: number }> = [];
    for (const l of cur.doc.lines) {
      const v = Math.round(((l.countedQty ?? 0) - l.bookQty) * 1000) / 1000;
      net += v;
      if (v > 0) positive++;
      if (v < 0) negative++;
      const denom = Math.abs(l.bookQty);
      const ratio = denom === 0 ? (v === 0 ? 0 : 1) : Math.abs(v) / denom;
      if (ratio > LARGE_VARIANCE_RATIO) {
        big.push({ lineNo: l.lineNo, itemCode: l.itemCode, bookQty: l.bookQty, countedQty: l.countedQty ?? 0, ratio: Math.round(ratio * 10000) / 10000 });
      }
    }
    if (big.length && !allowLarge) {
      throw pageFail('LARGE_VARIANCE',
        `有 ${big.length} 行差异率超过 ${Math.round(LARGE_VARIANCE_RATIO * 100)}%（如行 ${big[0]!.lineNo} ${big[0]!.itemCode} 账面 ${big[0]!.bookQty} 实盘 ${big[0]!.countedQty}），需 allowLargeVariance 确认`, 409);
    }

    // 可选：按差异调整结存（老 edit_clqcpdbnr 直接写 wlGyStore，无二次确认）
    const adjustments: Array<Record<string, unknown>> = [];
    if (adjustStock) {
      const tenant = currentTenantId();
      for (const l of cur.doc.lines) {
        const delta = Math.round(((l.countedQty ?? 0) - l.bookQty) * 1000) / 1000;
        if (delta === 0) continue;
        const buckets = l.buckets ?? [];
        if (!buckets.length) continue;
        // 调整到"绝对值最大的那个工序桶"上（差在哪就盘在哪，避免摊到无关工序）
        const target = [...buckets].sort((a, b2) => Math.abs(b2.qty) - Math.abs(a.qty))[0]!;
        await client.query(
          `update records_data
              set doc = jsonb_set(doc,'{quantity}', to_jsonb(coalesce((doc->>'quantity')::numeric,0) + $3::numeric)),
                  version = version + 1, updated_at = CURRENT_TIMESTAMP
            where tenant_id=$1 and kind='inventoryBalance' and key=$2`,
          [tenant, target.key, delta]);
        await store.insert('inventoryMovement', `${target.key}#${stocktakeNo}#${l.lineNo}`, {
          balanceKey: target.key, wldm: l.itemCode,
          gydm: target.key.split('#')[1] ?? '', bmdm: cur.doc.departmentCode,
          pmno: target.key.split('#')[3] ?? '',
          quantity: Math.abs(delta), sign: delta > 0 ? 1 : -1, delta,
          reason: `盘点差异调整（期间 ${cur.doc.periodNo}）`,
          refKind: KIND_STOCKTAKE, refKey: stocktakeNo, refLine: l.lineNo, version: '1',
        });
        adjustments.push({ lineNo: l.lineNo, itemCode: l.itemCode, bucket: target.key, delta });
      }
    }

    const summary = {
      lines: cur.doc.lines.length, positive, negative,
      netQty: Math.round(net * 1000) / 1000,
      largeVarianceLines: big.length,
    };
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<StocktakeDoc>(KIND_STOCKTAKE, stocktakeNo, cur.doc.version, (d) => ({
      ...d, status: 'posted', version: next, varianceSummary: summary, adjustments,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'post', by: currentTenantId(),
        adjustStock, adjustedLines: adjustments.length,
      }],
    }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return { stocktakeNo, status: 'posted', version: Number(next), summary, adjusted: adjustments.length, adjustStock };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      // 2026-12-05：movement 的 key 是确定性的（桶#盘点单#行号），并发过账时第二个事务
      // 会撞唯一键 → RECORD_ALREADY_EXISTS。语义上就是「并发重复提交」，映射成 409，
      // 不要暴露成 500（前端无法区分「服务崩了」和「你点太快了」）。
      if ((e as { code?: string }).code === 'RECORD_ALREADY_EXISTS') {
        throw pageFail('VERSION_CONFLICT', '盘点单已被并发过账，请刷新后重试', 409);
      }
      throw e;
    } finally {
      client.release();
    }
  });

  routes.set('GET stocktakes/{}', async (input) => {
    const stocktakeNo = need(paramsOf(input)['0'], 'stocktakeNo');
    const cur = await storeOf().get<StocktakeDoc>(KIND_STOCKTAKE, stocktakeNo);
    if (!cur) throw pageFail('NOT_FOUND', `盘点单 ${stocktakeNo} 不存在`, 404);
    return { item: cur.doc };
  });

  routes.set('GET stocktakes', async (input) => {
    const q = queryOf(input);
    const page = Math.max(1, Number(q.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 20)));
    const status = str(q.status);
    const r = await pool.query(
      `select count(*)::int c from records_data
        where tenant_id=$1 and kind=$2 and ($3::text is null or doc->>'status' = $3)`,
      [currentTenantId(), KIND_STOCKTAKE, status ?? null]);
    const rows = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and ($3::text is null or doc->>'status' = $3)
        order by created_at desc limit $4 offset $5`,
      [currentTenantId(), KIND_STOCKTAKE, status ?? null, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((x) => ({
        stocktakeNo: x.doc.stocktakeNo, periodNo: x.doc.periodNo,
        departmentCode: x.doc.departmentCode, status: x.doc.status,
        lineCount: (x.doc.lines ?? []).length, countedOn: x.doc.countedOn,
      })),
      total: r.rows[0].c, page, pageSize,
    };
  });

  return routes;
}
