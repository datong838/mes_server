/**
 * material-requisition.page.ts —— 物料需求申请（内部要料）读端点（2026-12-09）
 *
 * 为什么另起端点：这 4,328 单是车间/部门提的「要料申请」，与客户需求（demand_conversion）、
 * BOM 净需求（material_requirement）都是不同业务对象，不能塞进既有端点。
 * 三表已迁（material_requisition 4,328 / _line 9,408 / _binding 1,313）。
 *
 * 端点：GET material-requisition/list
 *   参数：direction=head|line（默认 head）、page、pageSize(≤200)、keyword、status
 *
 * 字段对齐（实测，非推测）：
 *   head：requisition_no / requested_on / status / source_kind
 *         + department.code|name（requesting_department_id → department）
 *         + employee.code|name（requested_by_id → employee）
 *         + line_count（子查询计数）
 *   line：requisition_no / line_no / item.code|name / requested_qty / approved_qty / issued_qty
 *         + uom.code（uom_id → uom；**源数据 uom_id 为空时返回 ''**，页面显示 —，不猜单位）
 *         + needed_on / status / raw_status / purpose / issued_to_name
 *
 * 口径铁律：
 *   1) 数量是原值（numeric → 字符串转数字），**跨单位绝不合计**（本库同单可出现只/块/kg）；
 *   2) status 是聚合枚举（pending/approved/rejected/issued/purchasing/mixed），
 *      raw_status 保留老系统原码 01–05，两者都返回，页面按需展示；
 *   3) 单位为空就返回空，不拿物料默认单位冒充。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface MaterialRequisitionRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MATERIAL_REQUISITION_PAGES: MaterialRequisitionRouteDef[] = [
  { path: 'material-requisition/list', method: 'GET', kind: 'query' },
];

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function createMaterialRequisitionHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET material-requisition/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const direction = (str(query?.direction) ?? 'head').toLowerCase();
    const keyword = (str(query?.keyword) ?? '').trim();
    const status = (str(query?.status) ?? '').trim();

    if (direction !== 'head' && direction !== 'line') {
      throw pageFail('INVALID_DIRECTION', `direction 只能是 head/line，收到 ${direction}`, 400);
    }

    const tenantId = currentTenantId();
    const isHead = direction === 'head';

    const headFrom = `
      from material_requisition r
      left join department d on d.id = r.requesting_department_id
      left join employee e on e.id = r.requested_by_id`;
    const lineFrom = `
      from material_requisition_line l
      join material_requisition r on r.id = l.requisition_id and r.tenant_id = l.tenant_id
      left join item i on i.id = l.item_id
      left join uom u on u.id = l.uom_id
      left join employee e2 on e2.id = l.issued_to_id`;

    const where: string[] = [isHead ? 'r.tenant_id = $1' : 'l.tenant_id = $1'];
    const args: unknown[] = [tenantId];

    if (status) {
      args.push(status);
      where.push(isHead ? `r.status = $${args.length}` : `l.status = $${args.length}`);
    }
    if (keyword) {
      args.push(`%${keyword}%`);
      const k = args.length;
      where.push(
        isHead
          ? `(r.requisition_no ilike $${k} or coalesce(d.name,'') ilike $${k} or coalesce(e.name,'') ilike $${k})`
          : `(r.requisition_no ilike $${k} or coalesce(i.name,'') ilike $${k} or coalesce(i.code,'') ilike $${k})`,
      );
    }
    const whereSql = where.join(' and ');

    const countR = await pool.query<{ c: string }>(
      `select count(*)::text c ${isHead ? headFrom : lineFrom} where ${whereSql}`,
      args,
    );
    const total = Number(countR.rows[0]?.c ?? 0);

    const listArgs = [...args, pageSize, (page - 1) * pageSize];
    const limitIdx = listArgs.length - 1;
    const offsetIdx = listArgs.length;

    const notes = {
      qty: '需求/已审/已发数量为源值，跨单位不相加',
      uom: '源数据单位为空时返回空字符串，页面显示 —',
      status: 'status 为聚合枚举，raw_status 为现有系统原码 01-05',
    };

    if (isHead) {
      const rows = await pool.query<{
        id: string; requisition_no: string; requested_on: string; status: string; source_kind: string;
        dep_code: string; dep_name: string; by_code: string; by_name: string; line_count: number;
      }>(
        `select r.id::text id,
                coalesce(r.requisition_no,'') requisition_no,
                coalesce(r.requested_on::text,'') requested_on,
                coalesce(r.status,'') status,
                coalesce(r.source_kind,'') source_kind,
                coalesce(d.code,'') dep_code,
                coalesce(d.name,'') dep_name,
                coalesce(e.code,'') by_code,
                coalesce(e.name,'') by_name,
                (select count(*)::int from material_requisition_line l
                  where l.tenant_id = r.tenant_id and l.requisition_id = r.id) line_count
         ${headFrom}
         where ${whereSql}
         order by r.requested_on desc nulls last, r.requisition_no desc
         limit $${limitIdx} offset $${offsetIdx}`,
        listArgs,
      );
      return {
        items: rows.rows.map((x) => ({
          id: x.id,
          requisitionNo: x.requisition_no,
          requestedOn: x.requested_on,
          status: x.status,
          sourceKind: x.source_kind,
          departmentCode: x.dep_code,
          departmentName: x.dep_name,
          requestedByCode: x.by_code,
          requestedByName: x.by_name,
          lineCount: x.line_count,
        })),
        total,
        page,
        pageSize,
        direction,
        notes,
      };
    }

    const rows = await pool.query<{
      id: string; requisition_no: string; line_no: number; item_code: string; item_name: string;
      requested_qty: string; approved_qty: string; issued_qty: string; uom_code: string;
      needed_on: string; status: string; raw_status: string; purpose: string; issued_to_name: string;
    }>(
      `select l.id::text id,
              coalesce(r.requisition_no,'') requisition_no,
              l.line_no,
              coalesce(i.code,'') item_code,
              coalesce(i.name,'') item_name,
              l.requested_qty::text requested_qty,
              l.approved_qty::text approved_qty,
              l.issued_qty::text issued_qty,
              coalesce(u.code,'') uom_code,
              coalesce(l.needed_on::text,'') needed_on,
              coalesce(l.status,'') status,
              coalesce(l.raw_status,'') raw_status,
              coalesce(l.purpose,'') purpose,
              coalesce(e2.name,'') issued_to_name
       ${lineFrom}
       where ${whereSql}
       order by r.requisition_no desc, l.line_no
       limit $${limitIdx} offset $${offsetIdx}`,
      listArgs,
    );

    return {
      items: rows.rows.map((x) => ({
        id: x.id,
        requisitionNo: x.requisition_no,
        lineNo: x.line_no,
        itemCode: x.item_code,
        itemName: x.item_name,
        requestedQty: toNum(x.requested_qty),
        approvedQty: toNum(x.approved_qty),
        issuedQty: toNum(x.issued_qty),
        uomCode: x.uom_code,
        neededOn: x.needed_on,
        status: x.status,
        rawStatus: x.raw_status,
        purpose: x.purpose,
        issuedToName: x.issued_to_name,
      })),
      total,
      page,
      pageSize,
      direction,
      notes,
    };
  });

  return routes;
}
