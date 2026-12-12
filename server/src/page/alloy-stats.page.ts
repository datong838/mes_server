/**
 * alloy-stats.page.ts —— 材质统计（按合金牌号看产量结构）（2026-12-09）
 *
 * 前端页面：/page/material-stats（设计版 MaterialStats.tsx，PR-06 产量结构）
 * 注意与既有 `material-stats` 端点区分：那是「物料收发统计」（按 cldm 材料码 + 金额），
 * 与「按合金牌号看产量」不是一回事，故另起 page/alloy-stats，不复用。
 *
 * ## 口径（三件事必须先说清，否则数字会被误读）
 *
 * ① **产量 = 每批首日的报工**，不是所有工序求和。
 *    实测同一批（型材号 XD-03-0044）在 00挤压 / 25精切 / 30抛光 / 46压弯 / 47整形 / 4包装
 *    六道工序各报一次，重量都在 356kg 左右 —— 全工序求和会放大约 7 倍
 *    （2026-11 全工序 2,076 吨 vs 首日报工 238 吨）。所以按 (型材号, 批号) 取最早业务日期，
 *    只汇总该日期的报工行；同一批后续工序是流转，不重复计。月份取该首日。
 *
 * ② **合金牌号取自订单明细 khddnr.clcz**（同一型材取出现次数最多的牌号），不取 wlmz.t_bjcz。
 *    两者都试过：wlmz.t_bjcz 只有 AL6063(565)/空(340)，khddnr.clcz 覆盖到 6063/6082/AL7003/SPCC，
 *    且能追到「这张订单要的是什么料」。型材号是两边的共同键（khddnr.cpdm = 报工 wldm）。
 *
 * ③ **成品率不返回**（null）：成品率 = 产出 ÷ 投入，投入侧（领用棒料）按材料码记录、
 *    材料档 pubclxx 没有合金牌号字段，无法按合金归集。宁可 null 显示 —，不给假数。
 *
 * 端点：GET page/alloy-stats?month=YYYY-MM&page&pageSize
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface AlloyStatsRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ALLOY_STATS_PAGES: AlloyStatsRouteDef[] = [
  { path: 'page/alloy-stats', method: 'GET', kind: 'query' },
];

const round2 = (x: number): number => Math.round(x * 100) / 100;

/** 上一期间（YYYY-MM → YYYY-MM）。 */
function prevMonth(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) return '';
  const y = Number(m[1]);
  const mm = Number(m[2]);
  return mm === 1 ? `${y - 1}-12` : `${y}-${String(mm - 1).padStart(2, '0')}`;
}

export function createAlloyStatsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/alloy-stats', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const reqMonth = (str(query?.month) ?? '').trim();

    // 期间：给了合法 YYYY-MM 就用，否则取报工里最新的月份（不写死 2026-11 这种示意日期）
    let period = /^\d{4}-\d{2}$/.test(reqMonth) ? reqMonth : '';
    if (!period) {
      const m = await pool.query<{ m: string | null }>(
        `select max(left(coalesce(doc->>'finishDate',''),7)) m
           from records_data
          where tenant_id=$1 and kind='legacy.full.produceFinishDetails'`, [tenantId]);
      period = m.rows[0]?.m ?? '';
    }
    if (!period) {
      return {
        period: '', prevPeriod: '', rows: [], summary: null,
        note: '老库报工明细（produceFinishDetails）没有业务日期，无法归月。',
      };
    }
    const prev = prevMonth(period);

    // 一次查询拿到 (月, 合金, 型材类别) 粒度：合金合计与类别构成都从这里聚合，避免两遍全表扫。
    const r = await pool.query<{
      period_month: string; alloy: string; lb: string;
      weight_kg: string; pieces: string; batches: string;
    }>(
      `with raw as (
         select btrim(doc->>'wldm') wldm,
                coalesce(nullif(btrim(doc->>'ph'),''), doc->>'flowVouId') batch,
                coalesce(doc->>'finishDate','') fd,
                left(coalesce(doc->>'finishDate',''),7) mth,
                coalesce(nullif(doc->>'weight','')::numeric,0) w,
                coalesce(nullif(doc->>'quantity','')::numeric,0) q
           from records_data
          where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
            and coalesce(doc->>'finishDate','') <> ''),
       bd as (
         select wldm, batch, min(fd) fd0 from raw group by 1,2),
       firstday as (
         select r.* from raw r
           join bd on bd.wldm = r.wldm and bd.batch = r.batch and r.fd = bd.fd0
          where r.mth in ($2, $3)),
       mp as (
         select cpdm, clcz from (
           select btrim(doc->>'cpdm') cpdm,
                  upper(coalesce(nullif(btrim(doc->>'clcz'),''),'未标牌号')) clcz,
                  row_number() over (partition by btrim(doc->>'cpdm') order by count(*) desc) rn
             from records_data
            where tenant_id=$1 and kind='legacy.full.khddnr'
              and coalesce(btrim(doc->>'cpdm'),'') <> ''
            group by 1,2) x where rn=1),
       lb as (
         select btrim(doc->>'wlxh') wlxh,
                coalesce(nullif(btrim(doc->>'t_wllb'),''), nullif(btrim(doc->>'wllb'),''), '未分类') t
           from records_data
          where tenant_id=$1 and kind='legacy.full.wlmz')
       select f.mth as period_month,
              coalesce(mp.clcz,'未标牌号') alloy,
              coalesce(lb.t,'未分类') lb,
              coalesce(sum(f.w),0)::text weight_kg,
              coalesce(sum(f.q),0)::text pieces,
              count(distinct (f.wldm || '#' || f.batch))::text batches
         from firstday f
         left join mp on mp.cpdm = f.wldm
         left join lb on lb.wlxh = f.wldm
        group by 1,2,3`, [tenantId, period, prev]);

    const cur = r.rows.filter((x) => x.period_month === period);
    const prevKg = new Map<string, number>();
    for (const x of r.rows) {
      if (x.period_month === prev) prevKg.set(x.alloy, (prevKg.get(x.alloy) ?? 0) + Number(x.weight_kg));
    }
    const totalKg = cur.reduce((s, x) => s + Number(x.weight_kg), 0);

    // 先按合金合并（类别构成保留在 types 里）
    const byAlloy = new Map<string, { kg: number; pieces: number; batches: number; types: Map<string, number> }>();
    for (const x of cur) {
      const a = byAlloy.get(x.alloy) ?? { kg: 0, pieces: 0, batches: 0, types: new Map<string, number>() };
      a.kg += Number(x.weight_kg);
      a.pieces += Number(x.pieces);
      a.batches += Number(x.batches);
      a.types.set(x.lb, (a.types.get(x.lb) ?? 0) + Number(x.weight_kg));
      byAlloy.set(x.alloy, a);
    }

    const all = [...byAlloy.entries()]
      .map(([alloy, a]) => {
        const p = prevKg.get(alloy);
        return {
          alloy,
          outputT: round2(a.kg / 1000),
          pieces: a.pieces,
          batches: a.batches,
          sharePct: totalKg > 0 ? round2((a.kg / totalKg) * 100) : null,
          yieldRate: null as number | null,
          // 上期该材质没产量 → null（不是 0%，避免"上期 0 吨"的假结论）
          momPct: p !== undefined && p > 0 ? round2(((a.kg - p) / p) * 100) : null,
          prevOutputT: p !== undefined ? round2(p / 1000) : null,
          types: [...a.types.entries()]
            .sort((x, y) => y[1] - x[1])
            .slice(0, 4)
            .map(([name, kg]) => ({
              name,
              ton: round2(kg / 1000),
              pct: a.kg > 0 ? round2((kg / a.kg) * 100) : null,
            })),
        };
      })
      .sort((a, b) => b.outputT - a.outputT);

    const start = (page - 1) * pageSize;
    return {
      period,
      prevPeriod: prev,
      rows: all.slice(start, start + pageSize),
      summary: {
        period,
        totalT: round2(totalKg / 1000),
        alloyCount: all.length,
        batchCount: all.reduce((s, x) => s + x.batches, 0),
        // 成品率无源（投入侧按材料码记录、材料档 pubclxx 无合金牌号）→ null，不给假值
        weightedYield: null as number | null,
        worstAlloy: null as string | null,
      },
      note: '产量口径 = 每批（型材号+批号）首日报工重量：同一批在挤压/精切/抛光/包装等多道工序各报一次，'
        + '全工序求和会放大约 7 倍，故只计首日、月份取首日业务日期。合金牌号取自订单明细 clcz'
        + '（同一型材取其最常被订购的牌号）。成品率缺投入侧（领料按材料码、材料档 pubclxx 无合金牌号字段），'
        + '故返回 null，页面显示 —。',
    };
  });

  return routes;
}
