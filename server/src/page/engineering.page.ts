/**
 * engineering.page.ts —— 工程任务路线（T4，2026-12-02）
 *
 * 覆盖：
 *   EngineeringTaskRouteApi.list   page/engineeringTaskRoute
 *
 * 真实数据（实测行数）：
 *   khddnr        19,959  订单行（khddbh 订单号 / cpdm 产品代码 / khcpdm·khcpmc 客户产品
 *                          / zt 状态码 / gyPath 工艺路径 / mz 数值单重 / pmno 模号）
 *   produceRoadMap 16,347  工艺路线行（wlxh=产品代码 / pmno 模号 / gymcDetails 工序名
 *                          / pmFollowOrder 工序序号，两者 100% 有值）
 *
 * 三条不能含糊的事实（2026-12-02 实测）：
 *   ① **zt 无字典**：值域实测 05(15,897)/04(3,952)/02(109)/06(1)。原值透出，
 *      不猜 02/04/05/06 的业务含义；页面过滤与展示均用原值。
 *   ② **gyPath 只有 30%**（5,998/19,959）：缺的按 (cpdm=wlxh, pmno||'normalPmno')
 *      查 produceRoadMap，按 pmFollowOrder 排序重建工序链（gymcDetails 优先，
 *      缺则 gycx 序号兜底）；两者都没有 → 空串（诚实空，不编路线）。
 *   ③ **mz 是数值且 scheduleMaterial 全空**：'工艺用料' 老库给不出用料名，
 *      只能给 mz 原值（数值，疑似单重，无字典不解释）；lastUpdateDate 全空 →
 *      updatedAt 传空串，页面显示 '—'。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { readLegacyPage, distinctCountsLegacy } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';

export interface EngineeringPageDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ENGINEERING_PAGES: EngineeringPageDef[] = [
  { path: 'page/engineeringTaskRoute', method: 'GET', kind: 'query' },
];

export function createEngineeringHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/engineeringTaskRoute', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));

    // 全量口径：这页是「导航 + 在制规模」，卡片上的「X 个项目 / X 个规格 / X 条路线」
    // 必须是全库去重数。2026-12-10 前是前端拿 200 条样本内存去重算的，19,959 行只看到
    // 200 行 → 数字严重低报（页面却写「全库」）。改为这里一次 SQL 算全量。
    const agg = await distinctCountsLegacy(pool, 'khddnr', [
      { alias: 'projects', fields: ['khcpmc', 'khcpdm'] },
      { alias: 'specs', fields: ['cpdm'] },
      { alias: 'routes', fields: ['gyPath'] },
      { alias: 'orders', fields: ['khddbh'] },
    ]);
    const stats = agg.counts;

    const r = await readLegacyPage<{
      _key: string; khddbh?: string; cpdm?: string; khcpdm?: string; khcpmc?: string;
      mz?: string | number; zt?: string; gyPath?: string; pmno?: string; lastUpdateDate?: string; jhsj?: string;
    }>(pool, {
      table: 'khddnr',
      filters: [{ field: 'zt', value: str(query?.status) }],
      allowedFields: ['zt', 'khddbh', 'cpdm', 'khcpdm'] as const,
      keyword: { fields: ['khddbh', 'khcpdm', 'khcpmc', 'cpdm'], value: str(query?.keyword) },
      page, pageSize,
    });

    // 缺 gyPath 的行：按 (cpdm=wlxh, pmno||'normalPmno') 批量查 produceRoadMap 重建工序链
    // 坑：多行订单可能命中同一 (wlxh,pmno)，pairs 不去重会让 join 翻倍（工序重复一遍），
    // 必须先按对去重（2026-12-02 冒烟发现）。
    const missing = r.items.filter((h) => !h.gyPath && h.cpdm);
    const chainMap = new Map<string, string>();
    if (missing.length > 0) {
      const pairSet = new Set<string>();
      const wlxhs: string[] = [];
      const pmnos: string[] = [];
      for (const h of missing) {
        const wlxh = String(h.cpdm);
        const pmno = String(h.pmno ?? '') || 'normalPmno';
        const key = `${wlxh}|${pmno}`;
        if (pairSet.has(key)) continue;
        pairSet.add(key);
        wlxhs.push(wlxh);
        pmnos.push(pmno);
      }
      const chains = await pool.query<{ wlxh: string; pmno: string; fo: string; g: string }>(
        `select w.doc->>'wlxh' as wlxh, w.doc->>'pmno' as pmno,
                w.doc->>'pmFollowOrder' as fo,
                coalesce(nullif(w.doc->>'gymcDetails',''), w.doc->>'gycx') as g
           from records_data w
           join unnest($2::text[], $3::text[]) as p(wlxh, pmno)
             on w.doc->>'wlxh' = p.wlxh and w.doc->>'pmno' = p.pmno
          where w.tenant_id=$1 and w.kind='legacy.full.produceRoadMap'
          order by nullif(w.doc->>'pmFollowOrder','')::int nulls last`,
        [currentTenantId(), wlxhs, pmnos],
      );
      const grouped = new Map<string, string[]>();
      for (const row of chains.rows) {
        if (!row.g) continue;
        const key = `${row.wlxh}|${row.pmno}`;
        const list = grouped.get(key) ?? [];
        list.push(row.g);
        grouped.set(key, list);
      }
      for (const [key, steps] of grouped) chainMap.set(key, steps.join('->'));
    }

    const items = r.items.map((h) => {
      const pmnoKey = String(h.pmno ?? '') || 'normalPmno';
      const routeName = String(h.gyPath ?? '') || chainMap.get(`${String(h.cpdm)}|${pmnoKey}`) || '';
      return {
        id: h._key,
        taskNo: String(h.khddbh ?? ''),
        customerProject: String(h.khcpmc ?? h.khcpdm ?? ''),
        productSpec: String(h.cpdm ?? ''),
        // mz 是数值且无字典（疑似单重），原样透出不改语义；scheduleMaterial 实测全空
        processMaterial: h.mz === undefined || h.mz === null ? '' : String(h.mz),
        routeName,
        // zt 老库原值（05/04/02/06），无字典不猜义
        status: String(h.zt ?? ''),
        // lastUpdateDate 实测 0/19959 有值（老库根本没启用这列）→ 空串，页面显示 '—' 并标注「老库无」
        updatedAt: String(h.lastUpdateDate ?? ''),
        // 但计划交期 jhsj 是 19959/19959 有值的真实字段，页面用它替代「更新时间」这一列
        dueDate: String((h as { jhsj?: string }).jhsj ?? ''),
      };
    });
    return { items, total: r.total, page, pageSize, stats };
  });

  return routes;
}
