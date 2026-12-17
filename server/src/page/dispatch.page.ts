/**
 * dispatch.page.ts —— 派工单（P12-1/P12-2，2026-12-13 用户定版）
 *
 * 用户定版：派到人（assignee 必填）；新建 dispatch_* 表；派工权以计划员为主，班组长、车间主任也有权。
 *
 * 端点：
 *   GET  page/dispatch/candidates?limit=  —— 未交订单 ∩ 有排产工序（可派工候选，真数）
 *   POST page/dispatch/create             —— 建派工单 + 明细（校验派工权、被派人在职）
 *   GET  page/dispatch/my-todo?employeeCode= —— 某人的待办（pending/accepted）
 *   POST page/dispatch/done               —— 完工（本人或被派工权人可操作）
 *
 * 口径：
 *   · 候选来自 khddnr（未交）+ khddcpzpgxb（排产工序）+ pubgyxx（工序名）+ khddml（交期）
 *   · 不产生任何假任务：没有 dispatch_item 就没有待办
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { ROLE_POSITION_MAP } from './role-position-map.js';

export interface DispatchRouteDef { path: string; method: 'GET' | 'POST'; kind: 'query' | 'command' }

export const DISPATCH_PAGES: DispatchRouteDef[] = [
  { path: 'page/dispatch/candidates', method: 'GET', kind: 'query' },
  { path: 'page/dispatch/create', method: 'POST', kind: 'command' },
  { path: 'page/dispatch/my-todo', method: 'GET', kind: 'query' },
  { path: 'page/dispatch/done', method: 'POST', kind: 'command' },
  { path: 'page/dispatch/reassign', method: 'POST', kind: 'command' },
  { path: 'page/dispatch/cancel', method: 'POST', kind: 'command' },
];

/** 派工权角色族：计划员 / 车间管理（主任·主管·生产经理） / 班组长 */
// 2026-12-13：ROLE-25「企业管理」为最高权限，可跨班组派工（用户定：企业管理=总经理/董事长级）
const DISPATCH_ROLES = new Set(['ROLE-06', 'ROLE-07', 'ROLE-08', 'ROLE-25']);

function fail(code: string, message: string, status: number): Error {
  const e = new Error(message) as Error & { code?: string; status?: number };
  e.code = code; e.status = status;
  return e;
}

export function createDispatchHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  /** 按工号取员工 + 其角色族（有效任职） */
  const employeeRoles = async (tenantId: string, code: string) => {
    const r = await pool.query<{ id: string; name: string; status: string; department_id: string | null }>(
      `select e.id::text, e.name, e.status, e.department_id::text
         from employee e
        where e.tenant_id = $1 and e.code = $2
        limit 1`,
      [tenantId, code],
    );
    const row = r.rows[0] ?? null;
    if (!row) return null;
    // 角色族用 role-position-map 反查（position 表没有 role 列）
    const roles = await pool.query<{ position_id: string }>(
      `select a.position_id::text from employment_assignment a
        where a.tenant_id = $1 and a.employee_id = $2::uuid
          and (a.valid_to is null or a.valid_to >= current_date)`,
      [tenantId, row.id],
    );
    const mapped = roles.rows
      .map((x) => ROLE_POSITION_MAP.find((m) => m.positionId === x.position_id)?.roleId ?? '')
      .filter(Boolean);
    return { id: row.id, name: row.name, status: row.status, departmentId: row.department_id, roles: mapped };
  };

  // ① 候选：未交订单 ∩ 有排产工序
  routes.set('GET page/dispatch/candidates', async (input) => {
    const q = (asPageInput(input).query ?? {}) as { limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const tenantId = currentTenantId();
    const r = await pool.query<{
      order_no: string; product_code: string; planned_qty: string; processes: string; due: string | null; customer: string | null;
    }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0) as ordered,
                coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) as shipped
           from records_data
          where tenant_id = $1 and kind = 'legacy.full.khddnr'
          group by 1
         having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) > 0
            and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0)
              < coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
       ), sch as (
         select btrim(doc->>'wfddbh') as o, doc->>'cpdm' as cp,
                max((doc->>'ypcsl')::numeric) as qty,
                string_agg(distinct doc->>'gydm', ',' order by doc->>'gydm') as gys
           from records_data
          where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb'
          group by 1, 2
       ), ord as (
         select btrim(doc->>'wfddbh') as o,
                max(coalesce(doc->>'jhsj','')) as due
           from records_data
          where tenant_id = $1 and kind = 'legacy.full.khddml'
          group by 1
       )
       select p.o as order_no, s.cp as product_code, s.qty::text as planned_qty, s.gys as processes,
              case when o.due is null or o.due = '' or o.due < '2000-01-01' then null else o.due end as due, null::text as customer
         from pend p join sch s on s.o = p.o
         left join ord o on o.o = p.o
        order by (o.due is null or o.due = '' or o.due < '2000-01-01'), o.due, p.o
        limit $2`,
      [tenantId, limit],
    );
    // 工序码 → 工序名
    const dict = await pool.query<{ gydm: string; gymc: string }>(
      `select doc->>'gydm' as gydm, doc->>'gymc' as gymc
         from records_data where tenant_id = $1 and kind = 'legacy.full.pubgyxx'`,
      [tenantId],
    );
    const nameOf = new Map(dict.rows.map((x) => [String(x.gydm ?? ''), String(x.gymc ?? '')]));
    return {
      rows: r.rows.map((x) => ({
        orderNo: x.order_no,
        productCode: x.product_code,
        plannedQty: Number(x.planned_qty),
        due: x.due,
        processes: String(x.processes || '').split(',').filter(Boolean).map((c) => ({ code: c, name: nameOf.get(c) ?? '' })),
      })),
      note: '候选 = 未交订单 ∩ 排产工序（khddnr × khddcpzpgxb）。计划量是现有订单产品量（按工序重复），'
        + '这里只用于选订单，不作为工序计划；派工数量由派工人填。',
    };
  });

  // ② 建派工单
  routes.set('POST page/dispatch/create', async (input) => {
    const b = (asPageInput(input).body ?? {}) as {
      dispatchDate?: string; dispatchedBy?: string; teamId?: string | null;
      items?: Array<{ orderNo?: string; productCode?: string; processCode?: string; assigneeCode?: string; plannedQty?: number; uom?: string }>;
    };
    const tenantId = currentTenantId();
    const by = String(b.dispatchedBy ?? '').trim();
    const date = String(b.dispatchDate ?? '').trim();
    const items = Array.isArray(b.items) ? b.items : [];
    if (!by) throw fail('INVALID_INPUT', '缺少 dispatchedBy（派工人工号）', 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail('INVALID_INPUT', 'dispatchDate 需为 YYYY-MM-DD', 400);
    if (!items.length) throw fail('INVALID_INPUT', '至少一条派工明细', 400);

    const dispatcher = await employeeRoles(tenantId, by);
    if (!dispatcher) throw fail('EMPLOYEE_NOT_FOUND', `派工人不存在（工号 ${by}）`, 404);
    if (dispatcher.status !== 'active') throw fail('EMPLOYEE_LEFT', '派工人已离职，不能派工', 403);
    const allowed = dispatcher.roles.some((r) => DISPATCH_ROLES.has(r));
    if (!allowed) {
      throw fail('DISPATCH_FORBIDDEN',
        `无派工权：当前任职角色族 ${dispatcher.roles.join('/') || '无'}，仅计划员/车间主任/班组长可派（ROLE-06/07/08）`, 403);
    }

    // 被派人校验（必须在职）
    const codes = [...new Set(items.map((i) => String(i.assigneeCode ?? '').trim()).filter(Boolean))];
    if (codes.length !== items.length) throw fail('INVALID_INPUT', '每条明细必须指定被派人（assigneeCode）', 400);
    const emp = await pool.query<{ id: string; code: string; name: string; status: string }>(
      `select id::text, code, name, status from employee
        where tenant_id = $1 and code = any($2::text[])`,
      [tenantId, codes],
    );
    const empOf = new Map(emp.rows.map((r) => [r.code, r]));
    const deptOf = new Map(
      (await pool.query<{ code: string; department_id: string | null }>(
        `select code, department_id::text from employee where tenant_id = $1 and code = any($2::text[])`,
        [tenantId, codes],
      )).rows.map((r) => [r.code, r.department_id]),
    );
    // P12-4 跨班组：只有班组长（不含计划员/车间主任）受同部门限制，开单与改派同一口径
    const onlyForeman = dispatcher.roles.includes('ROLE-08')
      && !dispatcher.roles.includes('ROLE-06') && !dispatcher.roles.includes('ROLE-07');
    for (const c of codes) {
      const e = empOf.get(c);
      if (!e) throw fail('EMPLOYEE_NOT_FOUND', `被派人不存在（工号 ${c}）`, 404);
      if (e.status !== 'active') throw fail('EMPLOYEE_LEFT', `被派人已离职（${c} ${e.name}）`, 409);
      if (onlyForeman && deptOf.get(c) !== dispatcher.departmentId) {
        throw fail('CROSS_TEAM_FORBIDDEN', `班组长只能派本班组的人（${e.name} 不在本班组）`, 403);
      }
    }

    const client = await pool.connect();
    try {
      await client.query('begin');
      const noR = await client.query<{ n: string }>(
        `select coalesce(max(substring(dispatch_no from '[0-9]+$')::int), 0)::text as n
           from dispatch_order where tenant_id = $1 and dispatch_date = $2`,
        [tenantId, date],
      );
      const seq = String(Number(noR.rows[0]?.n ?? 0) + 1).padStart(3, '0');
      const dispatchNo = `PG-${date.replace(/-/g, '')}-${seq}`;
      const orderR = await client.query<{ id: string }>(
        `insert into dispatch_order (tenant_id, dispatch_no, dispatch_date, team_id, dispatched_by_employee_id)
         values ($1, $2, $3, $4, $5::uuid) returning id::text`,
        [tenantId, dispatchNo, date, b.teamId ?? null, dispatcher.id],
      );
      const orderId = orderR.rows[0].id;
      for (const it of items) {
        const proc = String(it.processCode ?? '').trim();
        if (!proc) throw fail('INVALID_INPUT', '明细缺少 processCode', 400);
        const assignee = empOf.get(String(it.assigneeCode).trim())!;
        const dict = await client.query<{ gymc: string }>(
          `select doc->>'gymc' as gymc from records_data
            where tenant_id = $1 and kind = 'legacy.full.pubgyxx' and doc->>'gydm' = $2 limit 1`,
          [tenantId, proc],
        );
        await client.query(
          `insert into dispatch_item
             (tenant_id, dispatch_order_id, order_no, product_code, process_code, process_name,
              planned_qty, uom, assignee_employee_id)
           values ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9::uuid)`,
          [tenantId, orderId, it.orderNo ?? null, it.productCode ?? null, proc,
           dict.rows[0]?.gymc ?? null, it.plannedQty ?? null, it.uom ?? null, assignee.id],
        );
      }
      await client.query('commit');
      return { dispatchNo, dispatchOrderId: orderId, items: items.length, dispatchedBy: dispatcher.name };
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  // ③ 某人待办
  routes.set('GET page/dispatch/my-todo', async (input) => {
    const q = (asPageInput(input).query ?? {}) as { employeeCode?: string };
    const code = String(q.employeeCode ?? '').trim();
    if (!code) throw fail('INVALID_INPUT', '缺少 employeeCode', 400);
    const tenantId = currentTenantId();
    const r = await pool.query<{
      id: string; dispatch_no: string; dispatch_date: string; order_no: string | null;
      product_code: string | null; process_code: string; process_name: string | null;
      planned_qty: string | null; status: string;
    }>(
      `select i.id::text, o.dispatch_no, o.dispatch_date::text,
              i.order_no, i.product_code, i.process_code, i.process_name,
              i.planned_qty::text, i.status
         from dispatch_item i
         join dispatch_order o on o.id = i.dispatch_order_id
         join employee e on e.id = i.assignee_employee_id
        where i.tenant_id = $1 and e.code = $2 and i.status in ('pending', 'accepted')
        order by o.dispatch_date desc, i.created_at
        limit 200`,
      [tenantId, code],
    );
    return {
      rows: r.rows.map((x) => ({
        id: x.id, dispatchNo: x.dispatch_no, dispatchDate: x.dispatch_date,
        orderNo: x.order_no, productCode: x.product_code,
        processCode: x.process_code, processName: x.process_name,
        plannedQty: x.planned_qty === null ? null : Number(x.planned_qty), status: x.status,
      })),
      note: r.rows.length ? '按派工单生成的本人待办（真数据）' : '本人当前无派工单（未派工即无待办）',
    };
  });

  // ④ 完工
  routes.set('POST page/dispatch/done', async (input) => {
    const b = (asPageInput(input).body ?? {}) as { itemId?: string; by?: string; reportId?: string };
    const id = String(b.itemId ?? '').trim();
    const by = String(b.by ?? '').trim();
    if (!id || !by) throw fail('INVALID_INPUT', '缺少 itemId / by（操作人工号）', 400);
    const tenantId = currentTenantId();
    const who = await employeeRoles(tenantId, by);
    if (!who) throw fail('EMPLOYEE_NOT_FOUND', '操作人不存在', 404);
    const row = await pool.query<{ assignee: string; status: string }>(
      `select assignee_employee_id::text as assignee, status from dispatch_item
        where tenant_id = $1 and id = $2::uuid`,
      [tenantId, id],
    );
    const it = row.rows[0];
    if (!it) throw fail('NOT_FOUND', '派工明细不存在', 404);
    const isSelf = it.assignee === who.id;
    const canDispatch = who.roles.some((r) => DISPATCH_ROLES.has(r));
    if (!isSelf && !canDispatch) throw fail('DISPATCH_FORBIDDEN', '只有本人或有派工权的人可报完工', 403);
    if (it.status === 'done') return { ok: true, status: 'done', already: true };
    await pool.query(
      `update dispatch_item
          set status = 'done', done_at = now(), report_id = $3::uuid, updated_at = now(), row_version = row_version + 1
        where tenant_id = $1 and id = $2::uuid`,
      [tenantId, id, b.reportId ?? null],
    );
    return { ok: true, status: 'done' };
  });

  /** P12-4 公共：取明细 + 权限（改派/撤销同一套） */
  const loadItemForWrite = async (tenantId: string, itemId: string, by: string) => {
    const who = await employeeRoles(tenantId, by);
    if (!who) throw fail('EMPLOYEE_NOT_FOUND', '操作人不存在', 404);
    if (!who.roles.some((r) => DISPATCH_ROLES.has(r))) {
      throw fail('DISPATCH_FORBIDDEN', '只有计划员/车间主任/班组长可改派或撤销', 403);
    }
    const r = await pool.query<{ assignee: string; status: string; assignee_dept: string | null }>(
      `select i.assignee_employee_id::text as assignee, i.status, e.department_id::text as assignee_dept
         from dispatch_item i join employee e on e.id = i.assignee_employee_id
        where i.tenant_id = $1 and i.id = $2::uuid`,
      [tenantId, itemId],
    );
    const it = r.rows[0];
    if (!it) throw fail('NOT_FOUND', '派工明细不存在', 404);
    // 跨班组：只有班组长（不含计划员/车间主任）受同部门限制
    const onlyForeman = who.roles.includes('ROLE-08') && !who.roles.includes('ROLE-06') && !who.roles.includes('ROLE-07');
    return { who, it, onlyForeman };
  };

  // ⑤ 改派（留痕）
  routes.set('POST page/dispatch/reassign', async (input) => {
    const b = (asPageInput(input).body ?? {}) as { itemId?: string; toAssigneeCode?: string; by?: string; reason?: string };
    const tenantId = currentTenantId();
    const itemId = String(b.itemId ?? '').trim();
    const toCode = String(b.toAssigneeCode ?? '').trim();
    const by = String(b.by ?? '').trim();
    if (!itemId || !toCode || !by) throw fail('INVALID_INPUT', '缺少 itemId / toAssigneeCode / by', 400);
    const { who, it, onlyForeman } = await loadItemForWrite(tenantId, itemId, by);
    if (it.status === 'done' || it.status === 'cancelled') throw fail('ITEM_CLOSED', '已完工或已撤销的派工不能改派', 409);
    const target = await employeeRoles(tenantId, toCode);
    if (!target) throw fail('EMPLOYEE_NOT_FOUND', `被派人不存在（${toCode}）`, 404);
    if (target.status !== 'active') throw fail('EMPLOYEE_LEFT', '被派人已离职', 409);
    if (onlyForeman && target.departmentId !== who.departmentId) {
      throw fail('CROSS_TEAM_FORBIDDEN', '班组长只能在本班组内派工/改派（跨班组需车间主任或计划员）', 403);
    }
    await pool.query(
      `update dispatch_item set assignee_employee_id = $3::uuid, status = 'pending', accepted_at = null,
              updated_at = now(), row_version = row_version + 1
        where tenant_id = $1 and id = $2::uuid`,
      [tenantId, itemId, target.id],
    );
    await pool.query(
      `insert into dispatch_event (tenant_id, dispatch_item_id, action, from_employee_id, to_employee_id, by_employee_id, reason)
       values ($1, $2::uuid, 'reassign', $3::uuid, $4::uuid, $5::uuid, $6)`,
      [tenantId, itemId, it.assignee, target.id, who.id, b.reason ?? null],
    );
    return { ok: true, from: it.assignee, to: target.id, toName: target.name };
  });

  // ⑥ 撤销（留痕）
  routes.set('POST page/dispatch/cancel', async (input) => {
    const b = (asPageInput(input).body ?? {}) as { itemId?: string; by?: string; reason?: string };
    const tenantId = currentTenantId();
    const itemId = String(b.itemId ?? '').trim();
    const by = String(b.by ?? '').trim();
    if (!itemId || !by) throw fail('INVALID_INPUT', '缺少 itemId / by', 400);
    const { who, it } = await loadItemForWrite(tenantId, itemId, by);
    if (it.status === 'done') throw fail('ITEM_CLOSED', '已完工的派工不能撤销', 409);
    await pool.query(
      `update dispatch_item set status = 'cancelled', updated_at = now(), row_version = row_version + 1
        where tenant_id = $1 and id = $2::uuid`,
      [tenantId, itemId],
    );
    await pool.query(
      `insert into dispatch_event (tenant_id, dispatch_item_id, action, from_employee_id, by_employee_id, reason)
       values ($1, $2::uuid, 'cancel', $3::uuid, $4::uuid, $5)`,
      [tenantId, itemId, it.assignee, who.id, b.reason ?? null],
    );
    return { ok: true, status: 'cancelled' };
  });

  return routes;
}
