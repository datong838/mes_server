/**
 * job-factor.page.ts —— 职务计件系数（2026-12-09 DEV-3）
 *
 * 用户决策③：这张表要做，**默认放开权限**（不做鉴权阻塞）。
 *
 * 为什么新建业务对象：老库 182 张 legacy 表无此对象；端点 job-system 返回的是
 * 「模块×操作权限点清单」（sys_power 214 行，如「单位信息·查询」），与「挤压主机手 1.00」无关。
 *
 * 业务纪律（来自页面设计）：改系数会动一整个职务所有人的工资 → 版本化：
 *   同 role_code + effective_from 覆盖，不同生效日新增一条并保留旧版；prev_factor 记录上一版以便对比。
 *
 * 端点：
 *   GET  job-factor/list       列表（支持 department / payKind / keyword）
 *   POST job-factor/upsert     新增或改版
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface JobFactorRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'query' | 'command';
}

export const JOB_FACTOR_PAGES: JobFactorRouteDef[] = [
  { path: 'job-factor/list', method: 'GET', kind: 'query' },
  { path: 'job-factor/upsert', method: 'POST', kind: 'command' },
];

const PAY_KINDS = ['piece', 'time', 'fixed'];

function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown; value?: unknown } | null;
  const body = i?.body ?? i?.value ?? input;
  if (!body || typeof body !== 'object') throw pageFail('INVALID_ARGUMENT', '请求体必须是对象', 400);
  return body as Record<string, unknown>;
}

function needStr(v: unknown, name: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
const FIELD_LABELS: Record<string, string> = {roleCode: '岗位编码', roleName: '岗位名称', trialFactor: '试用系数'};
  if (!s) throw pageFail('INVALID_ARGUMENT', `请填写${FIELD_LABELS[name] ?? '必填项'}`, 400);
  return s;
}

function numOrNull(v: unknown, name: string, min: number, max: number): number | null {
  if (v === undefined || v === null || v === '') return null;
  const x = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(x) || x < min || x > max) {
    throw pageFail('INVALID_ARGUMENT', `${name} 必须在 ${min}–${max} 之间，收到 ${String(v)}`, 400);
  }
  return x;
}

function needDate(v: unknown, name: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw pageFail('INVALID_ARGUMENT', `${name} 必须是 YYYY-MM-DD，收到 ${s || '(空)'}`, 400);
  }
  return s;
}

export function createJobFactorHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET job-factor/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 100));
    const department = (str(query?.department) ?? '').trim();
    const payKind = (str(query?.payKind) ?? '').trim();
    const keyword = (str(query?.keyword) ?? '').trim();
    const tenantId = currentTenantId();

    const where: string[] = ['f.tenant_id = $1'];
    const args: unknown[] = [tenantId];
    if (department) { args.push(department); where.push(`f.department = $${args.length}`); }
    if (payKind) { args.push(payKind); where.push(`f.pay_kind = $${args.length}`); }
    if (keyword) {
      args.push(`%${keyword}%`);
      where.push(`(f.role_code ilike $${args.length} or f.role_name ilike $${args.length} or coalesce(f.note,'') ilike $${args.length})`);
    }

    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from job_factor f where ${where.join(' and ')}`, args);
    const total = Number(cnt.rows[0]?.c ?? 0);

    const r = await pool.query(
      `select f.id, f.role_code, f.role_name, f.department, f.process_name,
              f.factor::text, f.trial_factor::text, f.pay_kind, f.holder_count,
              f.prev_factor::text, f.status, f.note,
              to_char(f.effective_from,'YYYY-MM-DD') as effective_from
         from job_factor f
        where ${where.join(' and ')}
        order by f.department, f.role_code, f.effective_from desc
        limit ${pageSize} offset ${(page - 1) * pageSize}`, args);

    const deptRows = await pool.query<{ d: string }>(
      `select distinct department d from job_factor where tenant_id=$1 and department is not null order by 1`,
      [tenantId]);

    return {
      items: r.rows.map((x) => ({
        id: x.id,
        roleCode: x.role_code,
        roleName: x.role_name,
        department: x.department ?? '',
        processName: x.process_name ?? '',
        factor: Number(x.factor),
        trialFactor: x.trial_factor === null ? null : Number(x.trial_factor),
        payKind: x.pay_kind,
        holderCount: x.holder_count === null ? null : Number(x.holder_count),
        prevFactor: x.prev_factor === null ? null : Number(x.prev_factor),
        status: x.status,
        note: x.note ?? '',
        effectiveFrom: x.effective_from,
      })),
      total, page, pageSize,
      departments: deptRows.rows.map((x) => x.d),
      payKinds: ['piece', 'time', 'fixed'],
      note: '计件系数以挤压主机手 1.0000 为基准；改系数出新版本，旧版本保留。本表按用户决策默认放开权限。',
    };
  });

  routes.set('POST job-factor/upsert', async (input) => {
    const b = bodyOf(input);
    const roleCode = needStr(b.roleCode, 'roleCode');
    const roleName = needStr(b.roleName, 'roleName');
    const factor = numOrNull(b.factor, 'factor', 0, 10);
    if (factor === null) throw pageFail('INVALID_ARGUMENT', '请填写系数', 400);
    const trialFactor = numOrNull(b.trialFactor, 'trialFactor', 0, 10);
    const payKind = (str(b.payKind) ?? 'piece').toLowerCase();
    if (!PAY_KINDS.includes(payKind)) {
      throw pageFail('INVALID_ARGUMENT', `payKind 只能是 ${PAY_KINDS.join('/')}，收到 ${payKind}`, 400);
    }
    const effectiveFrom = needDate(b.effectiveFrom, 'effectiveFrom');
    const tenantId = currentTenantId();

    // 上一版系数：取同 role_code 最近一条（用于记录变化）
    const prev = await pool.query<{ f: string }>(
      `select factor::text f from job_factor
        where tenant_id=$1 and role_code=$2 order by effective_from desc limit 1`, [tenantId, roleCode]);
    const prevFactor = prev.rows[0] ? Number(prev.rows[0].f) : null;

    const r = await pool.query(
      `insert into job_factor
         (tenant_id, role_code, role_name, department, process_name, factor, trial_factor,
          pay_kind, holder_count, prev_factor, effective_from, note)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (tenant_id, role_code, effective_from) do update
         set role_name    = excluded.role_name,
             department   = excluded.department,
             process_name = excluded.process_name,
             factor       = excluded.factor,
             trial_factor = excluded.trial_factor,
             pay_kind     = excluded.pay_kind,
             holder_count = excluded.holder_count,
             note         = excluded.note,
             updated_at   = now(),
             row_version  = job_factor.row_version + 1
       returning id, role_code, factor::text, prev_factor::text,
                 to_char(effective_from,'YYYY-MM-DD') as effective_from, row_version`,
      [tenantId, roleCode, roleName,
       (str(b.department) ?? '').trim() || null, (str(b.processName) ?? '').trim() || null,
       factor, trialFactor, payKind,
       b.holderCount === undefined || b.holderCount === null || b.holderCount === '' ? null : num(b.holderCount, 0),
       prevFactor, effectiveFrom, (str(b.note) ?? '').slice(0, 200) || null]);

    const x = r.rows[0];
    return {
      id: x.id, roleCode: x.role_code,
      factor: Number(x.factor),
      prevFactor: x.prev_factor === null ? null : Number(x.prev_factor),
      effectiveFrom: x.effective_from,
      rowVersion: Number(x.row_version),
      note: prevFactor !== null && prevFactor !== factor
        ? `系数由 ${prevFactor} 改为 ${factor}（新版本，旧版本保留）` : '已保存',
    };
  });

  return routes;
}
