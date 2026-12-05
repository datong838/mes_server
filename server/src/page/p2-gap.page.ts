/**
 * p2-gap.page.ts —— P2 批次：有主表、缺少数关键字段的页面（2026-12-05 起）
 *
 * 交付纪律（见《接口缺口分批与验收-20261205.md》2 档）：
 *   **主表能给的给全，给不了的如实留空 + 表头/口径写明原因**，不用编码充名字、不用 0 充金额。
 *
 * 当前已实现：
 *   GET transport/handoff —— 配车与运输交接
 *
 * 数据源实测（tenant=1111，2026-12-05）：
 *   xsfhdml（销售发货单头）7,359 行
 *     carno 车牌 7,354（99.9%）· fhrq 发货日 7,359 · khdm 客户 7,359 · xsfhdh 单号 7,359
 *     jsrdm 7,359（**是「接收人」，不是司机**）· shfs 送货方式代码（01:7353 / 02:6）· thbs 退货标志
 *     去重后 **24 个车牌 / 2,425 个「车牌+日期」车次**
 *
 * 三条不能含糊的事实：
 *   ① **老库没有司机字段**：没有 driverName / driverPhone 的任何来源，只能留空。
 *      jsrdm 是「接收人代码」，拿它当司机会把收货人写成司机。
 *   ② **老库没有「托运单号」**：本接口用「该车次首张发货单号」填 consignmentNo，
 *      并在 note 里写明这不是托运单号 —— 不然看的人会以为老库有托运业务。
 *   ③ **老库没有运输状态**：status 按发货日期派生（早于今天→已交付、当天→运输中、未来→待交接），
 *      不是真实回单状态，note 里说清。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface P2RouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const P2_GAP_PAGES: P2RouteDef[] = [
  { path: 'transport/handoff', method: 'GET', kind: 'query' },
];

export function createP2GapHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 配车与运输交接 ──────────────────────────────────────────
  // 主键维度 = 「车牌 + 发货日」= 一趟车。老库一行是一个发货单，一辆车一天可能送多单，
  // 所以按车次聚合，而不是直接把发货单列表当交接单。
  routes.set('GET transport/handoff', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword) ?? '';
    const wantStatus = str(query?.status) ?? 'ALL';
    const tenantId = currentTenantId();

    const r = await pool.query<{
      plate: string; d: string; bills: string; custs: string; first_bill: string; returns: string;
    }>(
      `select coalesce(doc->>'carno','') plate,
              left(coalesce(doc->>'fhrq',''), 10) d,
              count(*)::text bills,
              count(distinct coalesce(doc->>'khdm',''))::text custs,
              min(coalesce(doc->>'xsfhdh','')) first_bill,
              count(*) filter (where coalesce(doc->>'thbs','') not in ('', '0', 'False', 'false'))::text returns
         from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and coalesce(doc->>'carno','') <> '' and left(coalesce(doc->>'fhrq',''), 10) <> ''
        group by 1, 2
        order by 2 desc, 1 asc`, [tenantId]);

    // 客户名：khdm → khqc/khjc（pubkhxx 572 行，名称 100% 有值）
    const cust = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code,
              coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const custMap = new Map(cust.rows.map((x) => [x.code, x.name]));

    // 车次内的客户名（用于 routeName）：再取一次按车次分组的客户
    const perTrip = await pool.query<{ plate: string; d: string; codes: string }>(
      `select coalesce(doc->>'carno','') plate, left(coalesce(doc->>'fhrq',''),10) d,
              string_agg(distinct coalesce(doc->>'khdm',''), ',') codes
         from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and coalesce(doc->>'carno','') <> '' and left(coalesce(doc->>'fhrq',''),10) <> ''
        group by 1, 2`, [tenantId]);
    const codesMap = new Map(perTrip.rows.map((x) => [`${x.plate}|${x.d}`, x.codes]));

    // 今天（服务端口径）：用于把「没有回单状态」的发货日派生为一个诚实的运输状态
    const today = new Date().toISOString().slice(0, 10);

    type Item = {
      handoffId: string;
      consignmentNo: string;
      vehiclePlate: string;
      driverName: string;
      driverPhone: string;
      routeName: string;
      departAt: string;
      status: string;
      cargoSummary: string;
    };

    const items: Item[] = r.rows.map((x) => {
      const bills = Number(x.bills);
      const custs = Number(x.custs);
      const codes = (codesMap.get(`${x.plate}|${x.d}`) ?? '').split(',').filter(Boolean);
      const names = codes.map((c) => custMap.get(c) ?? c);
      const routeName = names.length === 1 ? names[0]! : `${names.length} 个客户`;
      const status = x.d < today ? 'DELIVERED' : x.d === today ? 'IN_TRANSIT' : 'PENDING';
      const returns = Number(x.returns);
      return {
        handoffId: `TH-${x.plate}-${x.d}`,
        // 老库没有托运单号 —— 这里放「该车次首张发货单号」并在 note 说明，不留空也不编
        consignmentNo: x.first_bill,
        vehiclePlate: x.plate,
        driverName: '',
        driverPhone: '',
        routeName,
        departAt: x.d,
        status,
        cargoSummary:
          `${bills} 张发货单 · ${custs} 个客户` + (returns > 0 ? ` · 含 ${returns} 张退货` : ''),
      };
    });

    const filtered = items.filter((it) => {
      if (wantStatus !== 'ALL' && it.status !== wantStatus) return false;
      if (keyword) {
        const hay = `${it.vehiclePlate} ${it.routeName} ${it.consignmentNo} ${it.cargoSummary}`.toLowerCase();
        if (!hay.includes(keyword.toLowerCase())) return false;
      }
      return true;
    });
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      note:
        '口径：一行 = 一趟车（车牌 + 发货日）。老库 xsfhdml 一行是一个发货单，'
        + '一辆车一天送多单时这里合并，cargoSummary 写张数与客户数。'
        + '司机姓名/电话老库没有（jsrdm 是接收人代码，不是司机），两列为空。'
        + 'consignmentNo 填的是该车次首张发货单号 —— 老库没有托运单号。'
        + 'status 按发货日期派生（早于今天=已交付、当天=运输中、未来=待交接），不是回单状态。',
    };
  });

  return routes;
}
