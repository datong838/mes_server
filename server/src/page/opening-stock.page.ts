/**
 * opening-stock.page.ts —— 期初物料库存（2026-12-09，134 页处置第 1 个真可接页）
 *
 * 数据源（2026-12-08 实测）：
 *   老库 `yearInitStoreForMegerPh` 3,235 行，是唯一自带「期初/入/出/结存」四要素的快照表（见 D-24）。
 *   每行 = 一条「批号 × 物料 × 库位」的收发存，字段：
 *     ph 批号 / wldm 物料码 / wlmc 物料名 / iColor 色质 / iLength 定尺 /
 *     station 库位（形如 `仓库1-E8`，短横前是仓库、后是库位）/
 *     initQuantity 期初 / inQuantity 入库 / outQuantity 出库 / lastQuantity 结存
 *
 * 有源的列：仓库 / 库位 / 批次 / 物料 / 定尺 / 数量（=结存）。
 * 无源的列：材质 / 金额——老库这张表没有材质码与单价，返回 null，页面按「来源缺失」显示，不编。
 *
 * 端点：GET page/opening-stocktake?page&pageSize&keyword&warehouse
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';

export interface OpeningStockRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const OPENING_STOCK_PAGES: OpeningStockRouteDef[] = [
  { path: 'page/opening-stocktake', method: 'GET', kind: 'query' },
];

const KIND = 'legacy.full.yearInitStoreForMegerPh';
const round2 = (v: number) => Math.round(v * 100) / 100;

/** `仓库1-E8` → { wh: '仓库1', loc: 'E8' }；没有短横时整串当库位 */
function splitStation(raw: unknown): { wh: string | null; loc: string | null } {
  const s = String(raw ?? '').trim();
  if (!s) return { wh: null, loc: null };
  const i = s.indexOf('-');
  if (i < 0) return { wh: null, loc: s };
  return { wh: s.slice(0, i) || null, loc: s.slice(i + 1) || null };
}

export function createOpeningStockHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/opening-stocktake', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(5000, num(query?.pageSize, 50)); // 全库 3,235 行，页面一次取完才能算全库合计
    const keyword = (str(query?.keyword) ?? '').trim();
    const warehouse = (str(query?.warehouse) ?? '').trim();

    const where: string[] = ['kind = $1'];
    const args: unknown[] = [KIND];
    if (keyword) {
      args.push(`%${keyword}%`);
      const i = args.length;
      where.push(`(doc->>'ph' ILIKE $${i} OR doc->>'wlmc' ILIKE $${i} OR doc->>'wldm' ILIKE $${i} OR doc->>'station' ILIKE $${i})`);
    }
    if (warehouse) {
      args.push(`${warehouse}-%`);
      where.push(`doc->>'station' LIKE $${args.length}`);
    }
    const sqlWhere = where.join(' AND ');

    const totalQ = await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM records_data WHERE ${sqlWhere}`,
      args,
    );
    const total = Number(totalQ.rows[0]?.c ?? 0);

    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `SELECT doc FROM records_data
        WHERE ${sqlWhere}
        ORDER BY doc->>'ph', doc->>'station', doc->>'wldm'
        LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize],
    );

    const items = rows.rows.map((r, i) => {
      const d = r.doc;
      const { wh, loc } = splitStation(d.station);
      const qty = num(d.lastQuantity, 0);
      const len = String(d.iLength ?? '').trim();
      const rawBatch = String(d.ph ?? '').trim();
      // 老库有 316 行批号是空或 "0"（未记批号），不能当批号显示
      const batchSuspect = rawBatch === '' || rawBatch === '0';
      return {
        // React key 必须行级唯一（纪律 R-11）：批号+库位+物料码都相同的行确实存在，补序号
        id: `${String(d.ph ?? '')}#${String(d.station ?? '')}#${String(d.wldm ?? '')}#${i}`,
        wh,
        loc,
        batch: batchSuspect ? null : rawBatch,
        batchSuspect,
        material: String(d.wlmc ?? ''),
        materialCode: String(d.wldm ?? ''),
        spec: len && len !== '0' ? len : null,
        color: String(d.iColor ?? '').trim() || null,
        // 材质：这张表只有「类别名」(cllbmc)，没有材质码；不猜
        mat: null,
        qty: round2(qty),
        unit: 'kg',
        price: null,
        amount: null,
        initQty: round2(num(d.initQuantity, 0)),
        inQty: round2(num(d.inQuantity, 0)),
        outQty: round2(num(d.outQuantity, 0)),
        weight: d.lastWeight == null ? null : round2(num(d.lastWeight, 0)),
      };
    });

    // 汇总按全库口径算，不用当前页（D-52 的教训）
    const agg = await pool.query<{ rows: string; batches: string; stations: string; qty: string }>(
      `SELECT count(*)::int AS rows,
              count(DISTINCT doc->>'ph')::int AS batches,
              count(DISTINCT doc->>'station')::int AS stations,
              COALESCE(sum((doc->>'lastQuantity')::numeric), 0) AS qty
         FROM records_data WHERE ${sqlWhere}`,
      args,
    );
    // 无库位行数单独统计：老库 station 空的行无法归库位，页面要如实标出
    const noStationQ = await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM records_data WHERE kind = $1 AND COALESCE(doc->>'station','') = ''`,
      [KIND],
    );
    const summary = {
      rows: Number(agg.rows[0]?.rows ?? 0),
      batches: Number(agg.rows[0]?.batches ?? 0),
      locations: Number(agg.rows[0]?.stations ?? 0),
      totalQty: round2(Number(agg.rows[0]?.qty ?? 0)),
      noStation: Number(noStationQ.rows[0]?.c ?? 0),
      unit: 'kg',
    };

    const whQ = await pool.query<{ wh: string; n: number }>(
      `SELECT split_part(doc->>'station', '-', 1) AS wh, count(*)::int AS n
         FROM records_data WHERE kind = $1
        GROUP BY 1 ORDER BY 2 DESC`,
      [KIND],
    );

    return {
      items,
      total,
      page,
      pageSize,
      summary,
      warehouses: whQ.rows.map((x) => ({ name: x.wh, rows: Number(x.n) })),
      note:
        '数量取现有数据 yearInitStoreForMegerPh 的结存（lastQuantity），单位 kg；'
        + '仓库/库位取自 station（形如「仓库1-E8」，短横前是仓库）。'
        + '材质与金额两列现有数据没有来源，返回 null，页面按「来源缺失」显示，不填 0。'
        + '批号为空或为 "0" 的行共 316 条（现有数据未记批号），返回 batch=null 并标 batchSuspect。'
        + 'station 为空的行共 693 条，无法归库位，页面按「库位缺失」标出。'
        + '本页只读：现有系统期初建账走独立窗体，无写接口。',
    };
  });

  return routes;
}
