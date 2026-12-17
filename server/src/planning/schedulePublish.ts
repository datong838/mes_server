/**
 * planning/schedulePublish.ts —— B05 排程发布并入状态链的会话主体解析与排期展开工具。
 *
 * 来源方案：tasknet/专题-协同与任务链路设计-20261211/00-审核维护-技术方案-20261216.md
 *   P0-1：publish 只写 schedulePlanRelease 快照，未走 approved→dispatched；
 *   P0-2：审批人取请求体 by/byCode（可伪造）；
 *   P0-3：publish 不写 dispatch_order/item/event 与 schedule_assignment*。
 *
 * 本模块只做「服务端会话操作人」与「草案整合排期 → 派工/预约行」的纯计算，不读写库。
 */
import type { Pool, PoolClient } from 'pg';
import { currentPrincipal } from '../http/request-context.js';
import { pageFail } from '../page/page-support.js';

export interface ScheduleSessionOperator {
  employeeId: string;
  name: string;
  code: string;
  /** 账号名（真实凭证）或 dev-session（开发免登录会话绑定员工） */
  account: string;
  source: 'credential' | 'dev-session';
}

/**
 * 服务端会话操作人（不信任请求体 by/byCode）。
 *   ① 无请求上下文 / 非活跃账号 / 未绑定员工档案 → 401/403，拒绝操作（不编审批人）；
 *   ② 真实账号：auth.auth_credential(credential_id, tenant_id) → staff_id → 在职员工；
 *   ③ 开发免登录会话（AUTH_MODE=off 服务端注入 dev-credential）：仅当服务端显式配置
 *      DEV_SESSION_EMPLOYEE_CODE / DEV_SESSION_EMPLOYEE_ID 绑定真实在册员工时才放行，
 *      否则 401 SESSION_UNBOUND（未登录拒绝）。
 */
export async function resolveScheduleSessionOperator(
  db: Pool | PoolClient,
  tenantId: string,
): Promise<ScheduleSessionOperator> {
  const p = currentPrincipal();
  if (!p || !p.credentialId) {
    throw pageFail('NO_SESSION', '未登录：排程审批/发布必须由服务端会话确认操作人（请求未携带鉴权主体；请求体 by/byCode 一律忽略）', 401);
  }
  if (p.credentialId !== 'dev-credential') {
    const cred = await db.query<{ username: string; status: string; staff_id: string | null }>(
      `select username, status, staff_id::text as staff_id
         from auth.auth_credential
        where credential_id = $1 and tenant_id = $2`,
      [p.credentialId, tenantId],
    );
    const c = cred.rows[0];
    if (!c) throw pageFail('NO_SESSION', `会话主体 ${p.credentialId} 在租户内无有效账号，拒绝操作`, 401);
    if (c.status !== 'active') throw pageFail('ACCOUNT_DISABLED', `账号 ${c.username} 状态为 ${c.status}，不能审批/发布排程`, 403);
    if (!c.staff_id) {
      throw pageFail('ACTOR_UNBOUND', `账号 ${c.username} 未绑定员工档案（auth.auth_credential.staff_id 为空），不能作为排程审批/发布操作人`, 403);
    }
    const emp = await db.query<{ id: string; code: string | null; name: string | null; status: string }>(
      `select id::text as id, code, name, status from employee where tenant_id = $1 and id = $2::uuid`,
      [tenantId, c.staff_id],
    );
    const e = emp.rows[0];
    if (!e) throw pageFail('EMPLOYEE_NOT_FOUND', `账号 ${c.username} 绑定的员工档案不存在`, 403);
    if (e.status !== 'active') {
      throw pageFail('EMPLOYEE_LEFT', `账号 ${c.username} 绑定的员工 ${e.name ?? e.id} 已离职，不能审批/发布排程`, 403);
    }
    return { employeeId: e.id, name: e.name ?? c.username, code: e.code ?? '', account: c.username, source: 'credential' };
  }

  // 开发免登录会话：AUTH_MODE=on 下不应走到这里；仅在 off 且服务端显式绑定真实员工时放行
  const mode = (process.env.AUTH_MODE ?? 'off').toLowerCase();
  if (mode === 'on') throw pageFail('NO_SESSION', '未登录：AUTH_MODE=on 下必须携带有效访问令牌', 401);
  const devCode = (process.env.DEV_SESSION_EMPLOYEE_CODE ?? '').trim();
  const devId = (process.env.DEV_SESSION_EMPLOYEE_ID ?? '').trim();
  if (!devCode && !devId) {
    throw pageFail(
      'SESSION_UNBOUND',
      '未登录：开发免登录会话未绑定操作员工（服务端未配置 DEV_SESSION_EMPLOYEE_CODE），拒绝排程审批/发布；请求体 by/byCode 一律忽略',
      401,
    );
  }
  const emp = await db.query<{ id: string; code: string | null; name: string | null; status: string }>(
    `select id::text as id, code, name, status from employee
      where tenant_id = $1 and (($2 <> '' and code = $2) or ($3 <> '' and id::text = $3))
      limit 1`,
    [tenantId, devCode, devId],
  );
  const e = emp.rows[0];
  if (!e) throw pageFail('EMPLOYEE_NOT_FOUND', `开发会话绑定的员工不存在（DEV_SESSION_EMPLOYEE_CODE=${devCode || '-'}）`, 403);
  if (e.status !== 'active') throw pageFail('EMPLOYEE_LEFT', `开发会话绑定的员工 ${e.name ?? e.id} 已离职，不能审批/发布排程`, 403);
  return { employeeId: e.id, name: e.name ?? '', code: e.code ?? '', account: 'dev-session', source: 'dev-session' };
}

export interface PlanAssignmentRow {
  date: string;
  assignmentKey: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  orderNo: string;
  opCode: string;
  opName: string;
  teamCode: string;
  qty: number;
  start: string;
  end: string;
  shift: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 从草案 draft 提取整合排期：按日期（升序）展开 assignments；结构不合法直接 400，不猜。 */
export function collectPlanAssignments(doc: Record<string, any>): { planDates: string[]; byDate: Map<string, PlanAssignmentRow[]> } {
  const mergedPlans: Record<string, any> = {};
  if (doc.mergedPlans && typeof doc.mergedPlans === 'object' && !Array.isArray(doc.mergedPlans)) {
    for (const [d, p] of Object.entries(doc.mergedPlans as Record<string, any>)) {
      if (DATE_RE.test(d) && p && Array.isArray(p.assignments)) mergedPlans[d] = p;
    }
  }
  if (!Object.keys(mergedPlans).length && doc.mergedPlan && Array.isArray(doc.mergedPlan.assignments)) {
    const d = String(doc.mergedPlan.date ?? doc.planDate ?? '');
    if (DATE_RE.test(d)) mergedPlans[d] = doc.mergedPlan;
  }
  const planDates = Object.keys(mergedPlans).sort();
  const byDate = new Map<string, PlanAssignmentRow[]>();
  for (const d of planDates) {
    const list = mergedPlans[d].assignments as unknown[];
    const rows: PlanAssignmentRow[] = [];
    for (let i = 0; i < list.length; i++) {
      const a = (list[i] ?? {}) as Record<string, unknown>;
      const employeeId = String(a.employeeId ?? '').trim();
      const qty = Number(a.qty);
      if (!employeeId) throw pageFail('E_BAD_PLAN', `排期 ${d} assignments[${i}] 缺少 employeeId`, 400);
      if (!Number.isFinite(qty) || qty <= 0) throw pageFail('E_BAD_PLAN', `排期 ${d} assignments[${i}] qty 非法（需正数）`, 400);
      const start = String(a.start ?? '').trim();
      const end = String(a.end ?? '').trim();
      if (!/^\d{1,2}:\d{2}$/.test(start) || !/^\d{1,2}:\d{2}$/.test(end)) {
        throw pageFail('E_BAD_PLAN', `排期 ${d} assignments[${i}] 缺少合法起止时段（start/end）`, 400);
      }
      rows.push({
        date: d,
        assignmentKey: String(a.id ?? `${d}|${employeeId}|${i}`),
        employeeId,
        employeeCode: String(a.employeeCode ?? ''),
        employeeName: String(a.employeeName ?? ''),
        orderNo: String(a.orderNo ?? '').trim(),
        opCode: String(a.opCode ?? '').trim(),
        opName: String(a.opName ?? '').trim(),
        teamCode: String(a.teamCode ?? '').trim(),
        qty,
        start,
        end,
        shift: String(a.shift ?? '').trim(),
      });
    }
    byDate.set(d, rows);
  }
  return { planDates, byDate };
}

/** 日期 + HH:mm（东八区）→ 时间戳；end<=start 或 24:00 视为跨日次日。 */
export function assignmentWindow(date: string, start: string, end: string): { startsAt: Date; endsAt: Date } {
  const base = Date.parse(`${date}T00:00:00+08:00`);
  const minutesOf = (t: string): number => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(t);
    if (!m) throw pageFail('E_BAD_PLAN', `排期时段格式非法：${t}`, 400);
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const s = base + minutesOf(start) * 60_000;
  let e = base + minutesOf(end) * 60_000;
  if (e <= s) e += 24 * 60 * 60_000;
  return { startsAt: new Date(s), endsAt: new Date(e) };
}

/** 批量多行插入（分块避免超出 PG 参数上限）。 */
export async function insertMany(
  client: PoolClient,
  table: string,
  columns: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  chunkSize = 300,
): Promise<void> {
  for (let i = 0; i < rows.length; i += chunkSize) {
    const part = rows.slice(i, i + chunkSize);
    const vals: unknown[] = [];
    let n = 0;
    const tuples = part.map((row) => `(${row.map((v) => { vals.push(v); n += 1; return `$${n}`; }).join(',')})`);
    await client.query(`insert into ${table} (${columns.join(', ')}) values ${tuples.join(', ')}`, vals);
  }
}
