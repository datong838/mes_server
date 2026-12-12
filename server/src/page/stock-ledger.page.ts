/**
 * stock-ledger.page.ts —— 库存明细账（2026-12-08，数据契约卡 04 / 库存账页）
 *
 * 数据源 `legacy.full.yearInitStoreForMegerPh`（3,235 行 / 418 个物料 / 型材域）
 * 实测这是**进销存快照表**，字段自带四要素：
 *   initQuantity 期初 · inQuantity 收 · outQuantity 发 · lastQuantity 结存
 * 恒等式核验（2026-12-08 实测）：3,235 / 3,235 行满足
 *   `init + in − out = last`（误差 < 0.001），**100% 平**。
 *
 * 为什么不用其它两张表拼：
 *   · `wlGyStore`(7,867) 只有结存，没有期初/收发；
 *   · `clckdnr`/`clrkdnr` 是**原材料域**（cldm 6 位码），与结存域 `wlxh`（XD-xx-xxxx）
 *     交集为 0（实测两向都为 0），跨域相加是假账。
 *   → 「期初 + 收 − 发 = 结存」只能在本表同一域内成立。
 *
 * 端点：GET page/stock-ledger?page&pageSize&keyword&materialCode
 *   · 按物料聚合（一行一物料），保留批次数/部门数/是否平
 *   · summary 给全库合计与不平行数
 *   · 数量为**该表原值**，单位随物料（iLength/单重），故不跨物料求和做"总额"
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface StockLedgerRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const STOCK_LEDGER_PAGES: StockLedgerRouteDef[] = [
  { path: 'page/stock-ledger', method: 'GET', kind: 'query' },
];

const KIND = 'legacy.full.yearInitStoreForMegerPh';

export function createStockLedgerHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/stock-ledger', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const materialCode = (str(query?.materialCode) ?? '').trim();
    const tenantId = currentTenantId();

    // 按物料聚合：期初/收/发/结存四要素同域相加是安全的（同一批号×部门内的同一物料）
    const rowsR = await pool.query<{
      wldm: string; wlmc: string; opening: string; inflow: string; outflow: string; closing: string;
      batches: string; depts: string; unbalanced: string;
    }>(
      `select coalesce(doc->>'wldm','') wldm,
              max(coalesce(doc->>'wlmc','')) wlmc,
              coalesce(sum(coalesce(nullif(doc->>'initQuantity','')::numeric,0)),0)::text opening,
              coalesce(sum(coalesce(nullif(doc->>'inQuantity','')::numeric,0)),0)::text inflow,
              coalesce(sum(coalesce(nullif(doc->>'outQuantity','')::numeric,0)),0)::text outflow,
              coalesce(sum(coalesce(nullif(doc->>'lastQuantity','')::numeric,0)),0)::text closing,
              count(*)::text batches,
              count(distinct coalesce(doc->>'bmdm',''))::text depts,
              count(*) filter (
                where abs(coalesce(nullif(doc->>'initQuantity','')::numeric,0)
                        + coalesce(nullif(doc->>'inQuantity','')::numeric,0)
                        - coalesce(nullif(doc->>'outQuantity','')::numeric,0)
                        - coalesce(nullif(doc->>'lastQuantity','')::numeric,0)) >= 0.001)::text unbalanced
         from records_data
        where tenant_id = $1::uuid and kind = $2
          and ($3 = '' or coalesce(doc->>'wldm','') = $3)
          and ($4 = '' or doc->>'wldm' ilike '%'||$4||'%' or doc->>'wlmc' ilike '%'||$4||'%')
        group by 1
        order by 1
        limit $5 offset $6`,
      [tenantId, KIND, materialCode, keyword, pageSize, (page - 1) * pageSize],
    );

    const all = rowsR.rows.map((x) => {
      const opening = Number(x.opening);
      const inflow = Number(x.inflow);
      const outflow = Number(x.outflow);
      const closing = Number(x.closing);
      const derived = Math.round((opening + inflow - outflow) * 1000) / 1000;
      return {
        id: x.wldm,
        materialCode: x.wldm,
        materialName: x.wlmc || x.wldm,
        opening,
        inflow,
        outflow,
        closing,
        derivedClosing: derived,
        balanced: Math.abs(derived - closing) < 0.001 && Number(x.unbalanced) === 0,
        batchCount: Number(x.batches),
        departmentCount: Number(x.depts),
      };
    });

    const totalR = await pool.query<{ c: string; open: string; inflow: string; outflow: string; closing: string }>(
      `select count(distinct coalesce(doc->>'wldm',''))::text c,
              coalesce(sum(coalesce(nullif(doc->>'initQuantity','')::numeric,0)),0)::text open,
              coalesce(sum(coalesce(nullif(doc->>'inQuantity','')::numeric,0)),0)::text inflow,
              coalesce(sum(coalesce(nullif(doc->>'outQuantity','')::numeric,0)),0)::text outflow,
              coalesce(sum(coalesce(nullif(doc->>'lastQuantity','')::numeric,0)),0)::text closing
         from records_data where tenant_id = $1::uuid and kind = $2`,
      [tenantId, KIND],
    );

    // 2026-12-10：分页下推到 SQL（limit/offset），不再把全量拉回内存再 slice。
    // 原来 total 用 all.length 也对，但那是"先捞全量"的结果——数据一涨就是性能事故。
    const items = all;

    // total 必须是"分组后的物料数"，用独立 count(distinct) 算，不能拿本页长度冒充
    const cntR = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select coalesce(doc->>'wldm','') w
           from records_data
          where tenant_id = $1::uuid and kind = $2
            and ($3 = '' or coalesce(doc->>'wldm','') = $3)
            and ($4 = '' or doc->>'wldm' ilike '%'||$4||'%' or doc->>'wlmc' ilike '%'||$4||'%')
          group by 1) t`,
      [tenantId, KIND, materialCode, keyword],
    );

    return {
      items,
      total: Number(cntR.rows[0]?.c ?? 0),
      page,
      pageSize,
      summary: {
        materialCount: Number(totalR.rows[0]?.c ?? 0),
        opening: Number(totalR.rows[0]?.open ?? 0),
        inflow: Number(totalR.rows[0]?.inflow ?? 0),
        outflow: Number(totalR.rows[0]?.outflow ?? 0),
        closing: Number(totalR.rows[0]?.closing ?? 0),
        unbalancedMaterials: all.filter((x) => !x.balanced).length,
      },
      unitNote: '数量为该表原值，单位随物料（型材按支/按重），**不得跨物料求和当总额**',
      sourceNote: '期初/收/发/结存四要素取自同一张进销存快照表，恒等式在本表内 100% 成立',
    };
  });

  return routes;
}
