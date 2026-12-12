/**
 * inventory-lots.page.ts —— 库存批次档案只读投影（读 material_lot，2026-12-10）
 *
 * 为什么新建：/page/inventory（inventory.page.ts）是**新表 json-store 的在制结存**
 * （movements/balance 两张 doc store，0 业务行），与老库批次档案无关。
 * 页面「库存批次与库位」此前用 12 行自造样例（R-AB-01 / LB-2026-016 / 800 千克），本端点只读真库。
 *
 * 数据事实（实测，2026-12-10）：
 *   · material_lot 6,413 行 / 6,413 个 lot_no / 432 个 item（其中 3,425 行挂 LEGACY_DEFAULT_item 锚点）
 *   · quality_status 6,413 行**全是 pending**（迁移默认值，不是真实质量结论）→ 页面按原值显示 pending，不改写成「可用」
 *   · heat_no 仅 10 行有值；external_lot_no 0 行；manufactured_on 0 行 → 这三列不做成主列
 *   · **库位与账面数量没有承接**：
 *       inventory_balance 只有 1 行且 quantity=0 / piece_count 空
 *       inventory_txn 8,483 行只有表头（txn_no/txn_kind/status），inventory_txn_line 只有 1 行
 *     → 所以页面不给「账面数量」编任何数字，明确显示未承接；拟核对数量只做填写留存，不做差额结案
 *
 * 端点：
 *   GET page/inventory-lots?q=&only=&page=&pageSize=
 *     q     匹配 lot_no / 物料编码 / 物料名称 / 外部批号
 *     only  =abnormal 只看质量状态非 pending 的行（当前恒 0 行，这是真事实）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface InventoryLotsRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const INVENTORY_LOTS_PAGES: InventoryLotsRouteDef[] = [
  { path: 'page/inventory-lots', method: 'GET', kind: 'query' },
];

export function createInventoryLotsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/inventory-lots', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 50)));
    const q = (str(query?.q) ?? '').trim();
    const only = (str(query?.only) ?? '').trim();
    const tenantId = currentTenantId();

    const like = q ? `%${q.toLowerCase()}%` : null;
    const where = [
      'l.tenant_id = $1',
      like ? `(lower(l.lot_no) like $2 or lower(coalesce(i.code,'')) like $2 or lower(coalesce(i.name,'')) like $2 or lower(coalesce(l.external_lot_no,'')) like $2)` : '1=1',
      only === 'abnormal' ? `l.quality_status is distinct from 'pending'` : '1=1',
    ].join(' and ');
    const args: unknown[] = like ? [tenantId, like] : [tenantId];

    const totals = await pool.query(
      `select count(*)::int total,
              count(*) filter (where l.quality_status is distinct from 'pending')::int abnormal,
              count(distinct l.item_id)::int items
         from material_lot l
         left join item i on i.id = l.item_id
        where l.tenant_id = $1`,
      [tenantId],
    );

    const matched = await pool.query(
      `select count(*)::int c from material_lot l left join item i on i.id = l.item_id where ${where}`,
      args,
    );

    const rows = await pool.query(
      `select l.lot_no,
              coalesce(i.code,'') item_code,
              coalesce(i.name,'') item_name,
              l.quality_status,
              coalesce(l.heat_no,'') heat_no,
              coalesce(l.external_lot_no,'') external_lot_no,
              to_char(l.created_at, 'YYYY-MM-DD') created_on
         from material_lot l
         left join item i on i.id = l.item_id
        where ${where}
        order by case when btrim(l.lot_no) in ('-','0','') then 1 else 0 end, l.lot_no
        limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize],
    );

    // 缺口事实：余额/流水/流水行 各多少行（每次实测，不写死）
    const gap = await pool.query(
      `select
         (select count(*)::int from inventory_balance where tenant_id=$1) balance_rows,
         (select count(*)::int from inventory_balance where tenant_id=$1 and coalesce(quantity,0) <> 0) balance_nonzero,
         (select count(*)::int from inventory_txn where tenant_id=$1) txn_rows,
         (select count(*)::int from inventory_txn_line where tenant_id=$1) txn_line_rows`,
      [tenantId],
    );

    return {
      page,
      pageSize,
      total: totals.rows[0]?.total ?? 0,
      matched: matched.rows[0]?.c ?? 0,
      abnormal: totals.rows[0]?.abnormal ?? 0,
      items: totals.rows[0]?.items ?? 0,
      lots: rows.rows.map((r) => ({
        lotNo: r.lot_no,
        itemCode: r.item_code,
        itemName: r.item_name || r.item_code || '物料未命名',
        qualityStatus: r.quality_status,
        heatNo: r.heat_no,
        externalLotNo: r.external_lot_no,
        createdOn: r.created_on,
      })),
      gap: {
        balanceRows: gap.rows[0]?.balance_rows ?? 0,
        balanceNonZero: gap.rows[0]?.balance_nonzero ?? 0,
        txnRows: gap.rows[0]?.txn_rows ?? 0,
        txnLineRows: gap.rows[0]?.txn_line_rows ?? 0,
      },
    };
  });

  return routes;
}
