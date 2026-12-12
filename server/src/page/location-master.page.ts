/**
 * location-master.page.ts —— 库位主数据（2026-12-08，D-37 批次第 1 页）
 *
 * 数据源（全部实测，2026-12-08 17:30）：
 *   · `location`   93 行，其中 1 行为 `LEGACY_DEFAULT_location` 占位 → 真实 92
 *   · `warehouse`  11 行，其中 1 行为 `LEGACY_DEFAULT_warehouse` 占位 → 真实 10
 *   两表同一租户，`location.warehouse_id → warehouse.id`。
 *
 * 只有这些字段有源：`code` / `name` / `status` / 所属仓库 / `created_at`。
 * 视觉页还有「库区 / 类型 / 容量 / 属性 / 当前占用 / 引用单据 / 变更履历」——
 * **老库没有**，不编：这些列在返回里是 null，页面按「来源缺失」显示（纪律 6）。
 *
 * 端点：GET page/location-master?page&pageSize&keyword&status&warehouseCode
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface LocationMasterRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const LOCATION_MASTER_PAGES: LocationMasterRouteDef[] = [
  { path: 'page/location-master', method: 'GET', kind: 'query' },
];

const PLACEHOLDER = 'LEGACY_DEFAULT%';

export function createLocationMasterHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/location-master', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const keyword = (str(query?.keyword) ?? '').trim();
    const status = (str(query?.status) ?? '').trim();
    const warehouseCode = (str(query?.warehouseCode) ?? '').trim();
    const tenantId = currentTenantId();

    const rowsR = await pool.query<{
      code: string; name: string; status: string; created_at: string;
      wh_code: string; wh_name: string;
    }>(
      `select l.code, l.name, l.status, to_char(l.created_at,'YYYY-MM-DD') created_at,
              coalesce(w.code,'') wh_code, coalesce(w.name,'') wh_name
         from location l
         left join warehouse w on w.id = l.warehouse_id and w.tenant_id = l.tenant_id
        where l.tenant_id = $1::uuid
          and l.code not like $2
          and ($3 = '' or l.status = $3)
          and ($4 = '' or w.code = $4)
          and ($5 = '' or l.code ilike '%'||$5||'%' or l.name ilike '%'||$5||'%')
        order by l.code`,
      [tenantId, PLACEHOLDER, status, warehouseCode, keyword],
    );

    const all = rowsR.rows.map((r) => ({
      id: r.code,
      code: r.code,
      name: r.name,
      status: r.status,
      statusLabel: r.status === 'active' ? '在用' : r.status === 'inactive' ? '停用' : r.status,
      // 93/93 库位的 warehouse_id 全指 LEGACY_DEFAULT_warehouse（实测 2026-12-08）
      // → 仓库归属是占位，不可当业务归属展示；保留原码但在页面层标"来源缺失"
      warehouseCode: r.wh_code.startsWith('LEGACY_DEFAULT') ? null : r.wh_code,
      warehouseName: r.wh_name.startsWith('LEGACY_DEFAULT') ? null : (r.wh_name || r.wh_code || null),
      warehousePlaceholder: r.wh_code.startsWith('LEGACY_DEFAULT'),
      codeSuspect: r.code === '-' || r.name === '-',
      createdAt: r.created_at,
      // 以下字段老库无源，统一返回 null（不是 ''：'' 会被页面显示成空值，null 走"来源缺失"）
      zoneName: null,
      locationType: null,
      capacity: null,
      capacityUnit: null,
      attribute: null,
      occupancy: null,
      refs: null,
      history: null,
    }));

    const whR = await pool.query<{ code: string; name: string; n: string }>(
      `select w.code, coalesce(w.name,w.code) name, count(l.*)::text n
         from warehouse w
         left join location l on l.warehouse_id = w.id and l.tenant_id = w.tenant_id and l.code not like $2
        where w.tenant_id = $1::uuid and w.code not like $2
        group by 1,2 order by 1`,
      [tenantId, PLACEHOLDER],
    );

    const start = (page - 1) * pageSize;
    return {
      items: all.slice(start, start + pageSize),
      total: all.length,
      page,
      pageSize,
      warehouses: whR.rows.map((w) => ({ code: w.code, name: w.name, locationCount: Number(w.n) })),
      summary: {
        total: all.length,
        inUse: all.filter((x) => x.status === 'active').length,
        off: all.filter((x) => x.status === 'inactive').length,
        merged: 0,
        occupied: null,
      },
      // 口径写明：哪些列有源、哪些没有（页面顶部展示）
      note:
        '库位编码/名称/状态/建档日期取自 location（93 行，含 1 行 LEGACY_DEFAULT 占位，真实 92）。'
        + '**仓库归属无源**：93/93 库位的 warehouse_id 都指向 LEGACY_DEFAULT_warehouse，属占位不是业务归属。'
        + '库区、类型、容量、属性、当前占用、引用单据、变更履历同样无源。以上一律按「来源缺失」显示，不填占位值。'
        + '另 `-` 这行是源数据脏值，已用 codeSuspect 标出。',
    };
  });

  return routes;
}
