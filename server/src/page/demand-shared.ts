/**
 * demand-shared.ts —— X21/B113 · 正向需求行「共享口径」模块
 *
 * 背景：demand-pool（X21 需求列表换源）与 demand-lines（X07 正向需求行）两接口
 * 原各自复制了一份几乎相同的 khddml/khddnr CTE 口径 SQL（order-production.page.ts
 * 两处 ~30 行重复），口径漂移风险高（改一处漏一处）。本模块把「已确认客户订单
 * 正向需求行」的判定口径抽成一份共享查询：
 *
 *   口径（与排期台同源，不改任何 SQL 语义）：
 *   - 订单头 legacy.full.khddml：zt='05'（订单确认）→ 已确认订单
 *   - 订单行 legacy.full.khddnr：dhsl>0 且 dhsl>sjfhsl（订货大于0、尚未发完）
 *   - 行键 khdd:${wfddbh}#${cx}（与排期任务同键）
 *   - 客户名 pubkhxx（khqc/khjc），产品名 wlmz（wlxh=cpdm）
 *
 * 两接口差异（保留，不改语义）：
 *   - demand-pool 额外取 pmno（排模号）/ hssl（换算支数）；
 *   - demand-pool 额外联查在制/已产/排期/派工（状态判定与 planDates/dispatchNos）。
 *
 * B113 复验时同时补登了 /order/ 交付族 4 页与 delivery-risk 的 VISUAL_DOMAIN /
 * workspacePageMap 归域（前端侧），见证据 B113-验收.md。
 */
import type { Pool } from 'pg';
import { currentTenantId } from '../http/request-context.js';

export interface DemandSharedRow {
  wf: string;        // 我方订单号 wfddbh
  cx: string;        // 行号
  cp: string;        // 产品代码 cpdm
  khddbh: string;    // 客户订单号
  pmno: string;      // 排模号（pool 用；lines 原口径无此列，保持 ''）
  dh: number;        // 订货 dhsl
  sj: number;        // 实发 sjfhsl
  remain: number;    // 未发余量 dh-sj
  hs: number;        // 换算支数 hssl（pool 用；lines 原口径无此列）
  due: string;       // 交期 jhsj（前 10 位）
  khdm: string;      // 客户代码
  khqc: string;      // 客户全称
  khjc: string;      // 客户简称
  wlmc: string;      // 产品名称（wlmz.wlmc）
}

/** 行键（与排期任务同键）：khdd:${wfddbh}#${cx} */
export const demandLineKey = (wf: string, cx: string): string => `khdd:${wf}#${cx}`;

/**
 * 正向需求行共享口径查询（一份 SQL，两接口共用）。
 * 超集字段（pmno/hs）一并取——demand-lines 原口径无这两列，
 * 多取不改语义，不参与该接口的过滤与返回（见调用侧注释）。
 */
export async function queryConfirmedDemandLines(pool: Pool): Promise<DemandSharedRow[]> {
  const tenantId = currentTenantId();
  const r = await pool.query<Record<string, string>>(
    `with ml as (
       select distinct on (btrim(doc->>'wfddbh'))
              btrim(doc->>'wfddbh') wf, coalesce(doc->>'zt','') zt,
              btrim(coalesce(doc->>'khdm','')) khdm
         from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddml'
     ), k as (
       select doc->>'khdm' khdm, max(doc->>'khqc') khqc, max(doc->>'khjc') khjc
         from records_data where tenant_id = $1::uuid and kind = 'legacy.full.pubkhxx' group by 1
     ), nr as (
       select btrim(doc->>'wfddbh') wf, btrim(doc->>'cx') cx, btrim(doc->>'cpdm') cp,
              btrim(coalesce(doc->>'khddbh','')) khddbh,
              coalesce(nullif(doc->>'pmno',''), '') pmno,
              coalesce(nullif(doc->>'dhsl','')::numeric,0) dh,
              coalesce(nullif(doc->>'sjfhsl','')::numeric,0) sj,
              coalesce(nullif(doc->>'hssl','')::numeric,0) hs,
              left(coalesce(doc->>'jhsj',''),10) due
         from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddnr'
     )
     select nr.wf, nr.cx, nr.cp, nr.khddbh, nr.pmno, nr.dh, nr.sj, (nr.dh - nr.sj) remain, nr.hs, nr.due,
            ml.khdm, coalesce(k.khqc, '') khqc, coalesce(k.khjc, '') khjc,
            coalesce(w.doc->>'wlmc', '') wlmc
       from nr
       join ml on ml.wf = nr.wf and ml.zt = '05'
       left join k on k.khdm = ml.khdm
       left join records_data w on w.tenant_id = $1::uuid and w.kind = 'legacy.full.wlmz' and btrim(w.doc->>'wlxh') = nr.cp
      where nr.dh > 0 and nr.dh > nr.sj
      order by nr.due asc, nr.wf asc, nr.cx asc`,
    [tenantId],
  );
  return r.rows as unknown as DemandSharedRow[];
}
