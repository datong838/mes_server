/**
 * personnel.page.ts —— 人事异动（Frontend `PersonnelChangeApi` 的真实现）
 *
 * 前端声明（`pages/d/personnelChange/personnelChange.tsx`）：
 *   list(params: { page, pageSize, keyword? }): Promise<{ items, total }>
 *   create(input: Omit<PersonnelChangeDraft,'id'|'status'|'updatedAt'>): Promise<PersonnelChangeDraft>
 *   PersonnelChangeDraft { id, employeeId, employeeName, fromPosition, toPosition, effectiveDate, reason, status, updatedAt }
 *   PersonnelChangeStatus = 'draft' | 'submitted' | 'approved' | 'rejected'
 *
 * 老库对应数据：
 *   `employeeTrans` **279 行**（ygdm / oldBmdm / transBmdm / transDate / zdrdm / zdrq / note）
 *   `employeeStation` 1,276 行（岗位变动）、`pubygxx` 1,026 行（员工姓名）
 *
 * 映射（有落差的地方照实说明）：
 *   employeeId   ← ygdm
 *   employeeName ← pubygxx.ygxm（关联 ygdm）
 *   fromPosition ← oldBmdm（**老表记的是部门不是岗位**；employeeTrans 只有部门异动，没有岗位异动）
 *   toPosition   ← transBmdm
 *   effectiveDate← transDate
 *   reason       ← note（实测 279 行里 note 多为空）
 *   status       ← 老数据无状态字段，历史异动一律 `approved`（已生效）
 *
 * 新建走新实体 `personnelChange`（老表只读），状态从 `draft` 起。
 *
 * 路由：
 *   GET  /api/tnet/personnel-changes           分页列表（老异动 + 新单）
 *   POST /api/tnet/personnel-changes           新建
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface PersonnelRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PERSONNEL_PAGES: PersonnelRouteDef[] = [
  { path: 'personnel-changes', method: 'GET', kind: 'query' },
  { path: 'personnel-changes', method: 'POST', kind: 'command' },
];

export const KIND_PERSONNEL_CHANGE = 'personnelChange';

export type PersonnelChangeStatus = 'draft' | 'submitted' | 'approved' | 'rejected';

export interface PersonnelChangeDraft {
  id: string;
  employeeId: string;
  employeeName: string;
  fromPosition: string;
  toPosition: string;
  effectiveDate: string;
  reason: string;
  status: PersonnelChangeStatus;
  updatedAt: string;
}

interface ChangeDoc {
  id: string;
  employeeId: string;
  employeeName: string;
  fromPosition: string;
  toPosition: string;
  effectiveDate: string;
  reason: string;
  status: PersonnelChangeStatus;
  version: string;
  updatedAt: string;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}
function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
}
function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown };
  return (i?.body ?? {}) as Record<string, unknown>;
}
function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

export function createPersonnelHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('GET personnel-changes', async (input) => {
    const q = queryOf(input);
    const page = Math.max(1, Number(q.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 20)));
    const keyword = str(q.keyword);

    // 老异动：一次 join 出姓名，避免 N+1
    const legacy = await pool.query(
      `select t.key, t.doc,
              (select e.doc->>'ygxm' from records_data e
                where e.tenant_id=t.tenant_id and e.kind='legacy.full.pubygxx'
                  and e.doc->>'ygdm' = t.doc->>'ygdm' limit 1) name
         from records_data t
        where t.tenant_id=$1 and t.kind='legacy.full.employeeTrans'
        order by coalesce(t.doc->>'transDate','') desc, t.key`,
      [currentTenantId()]);

    const legacyItems: PersonnelChangeDraft[] = legacy.rows.map((r) => {
      const d = r.doc as Record<string, unknown>;
      return {
        id: `LEGACY-${String(r.key)}`,
        employeeId: String(d.ygdm ?? ''),
        employeeName: String(r.name ?? ''),
        fromPosition: String(d.oldBmdm ?? ''),
        toPosition: String(d.transBmdm ?? ''),
        effectiveDate: String(d.transDate ?? ''),
        reason: String(d.note ?? ''),
        status: 'approved' as const,   // 历史异动已生效
        updatedAt: String(d.zdrq ?? d.transDate ?? ''),
      };
    });

    const created = await storeOf().list<ChangeDoc>(KIND_PERSONNEL_CHANGE, { limit: 2000 });
    const newItems: PersonnelChangeDraft[] = created.map((r) => ({
      id: r.doc.id, employeeId: r.doc.employeeId, employeeName: r.doc.employeeName,
      fromPosition: r.doc.fromPosition, toPosition: r.doc.toPosition,
      effectiveDate: r.doc.effectiveDate, reason: r.doc.reason,
      status: r.doc.status, updatedAt: r.doc.updatedAt,
    }));

    let all = [...newItems, ...legacyItems];   // 新单在前
    if (keyword) {
      const k = keyword.toLowerCase();
      all = all.filter((x) => x.employeeId.toLowerCase().includes(k)
        || x.employeeName.toLowerCase().includes(k)
        || x.fromPosition.toLowerCase().includes(k)
        || x.toPosition.toLowerCase().includes(k));
    }
    const total = all.length;
    return { items: all.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize };
  });

  routes.set('POST personnel-changes', async (input) => {
    const b = bodyOf(input);
    const employeeId = need(str(b.employeeId), 'employeeId');
    const fromPosition = need(str(b.fromPosition), 'fromPosition');
    const toPosition = need(str(b.toPosition), 'toPosition');
    const effectiveDate = need(str(b.effectiveDate), 'effectiveDate');
    if (fromPosition === toPosition) {
      throw pageFail('SAME_POSITION', '原岗位与目标岗位相同，无需异动', 400);
    }
    // 员工必须存在（老库 1,026 行里查）
    const emp = await pool.query(
      `select doc->>'ygxm' name from records_data
        where tenant_id=$1 and kind='legacy.full.pubygxx' and doc->>'ygdm'=$2 limit 1`,
      [currentTenantId(), employeeId]);
    if (!emp.rowCount) throw pageFail('EMPLOYEE_NOT_FOUND', `员工 ${employeeId} 不存在`, 404);

    const id = `PC-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const now = new Date().toISOString();
    const doc: ChangeDoc = {
      id, employeeId,
      employeeName: String(emp.rows[0].name ?? ''),
      fromPosition, toPosition, effectiveDate,
      reason: str(b.reason) ?? '',
      status: 'draft', version: '1', updatedAt: now,
    };
    await storeOf().insert<ChangeDoc>(KIND_PERSONNEL_CHANGE, id, doc);
    return {
      item: {
        id, employeeId: doc.employeeId, employeeName: doc.employeeName,
        fromPosition, toPosition, effectiveDate, reason: doc.reason,
        status: doc.status, updatedAt: now,
      },
    };
  });

  return routes;
}
