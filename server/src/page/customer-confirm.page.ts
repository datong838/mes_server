/**
 * customer-confirm.page.ts —— M4-2 page 聚合层试点（只读聚合 + 一次状态迁移）。
 *
 * 背景（R1/R2 实测）：前端 260 个端点里 91 条是 `page/*`，而契约 594 条里
 * **没有任何 page.* api** —— 前端主要数据源后端从未存在。M4-2 的目标不是一次补 91 条，
 * 而是先证明"page 层能读真表、能被前端页面真用起来"，故只做一页两个端点。
 *
 * 纪律（写进本文件，后续 page 卡沿用）：
 *  1. **只读聚合为主**：list 直接查 `records_data`，不做业务编排、不写库；
 *  2. 唯一的写动作是 confirm，且必须走 JsonStore.patch（CAS），并落幂等记录；
 *  3. 租户只来自请求上下文（ALS），绝不信客户端字段；
 *  4. 数据 kind 与前端字段一一对应（CustomerProjectDoc），不新增"第二套模型"。
 */
import type { Pool } from 'pg';
import { createJsonStore } from '../db/json-store.js';
import { currentTenantId } from '../http/request-context.js';
import type { HandlerFn } from '../http/server.js';

export const KIND_DOC = 'customerProjectDoc';
export const KIND_IDEM = 'idempotency:page.customerConfirm.confirm';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

/** 本试点暴露的两个端点（供路由表登记）。 */
export const CUSTOMER_CONFIRM_PAGES: PageRouteDef[] = [
  { path: 'page/customerConfirm/list', method: 'GET', kind: 'query' },
  { path: 'page/customerConfirm/confirm', method: 'POST', kind: 'command' },
];

interface ListQuery {
  customerCode?: string;
  projectCode?: string;
  docType?: string;
  status?: string;
  page?: string;
  pageSize?: string;
}

interface Doc {
  id: string;
  customerCode?: string;
  customerName?: string;
  projectCode?: string;
  projectName?: string;
  docType?: string;
  docNo?: string;
  version?: string;
  status?: 'DRAFT' | 'CONFIRMED' | 'ARCHIVED';
  confirmedBy?: string | null;
  confirmedAt?: string | null;
  updatedAt?: string;
  [k: string]: unknown;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function storeOf(pool: Pool): ReturnType<typeof createJsonStore> {
  return createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
}

export function createCustomerConfirmHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/customerConfirm/list', async (input: unknown, ...rest: unknown[]) => {
    void rest;
    const boxed = input as { query?: ListQuery; body?: unknown } | undefined;
    const q: ListQuery = boxed?.query ?? {};
    const page = Math.max(1, Number(q.page ?? 1) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 20) || 20));
    const tenantId = currentTenantId();

    const where: string[] = ['tenant_id = $1', 'kind = $2'];
    const args: unknown[] = [tenantId, KIND_DOC];
    const push = (sqlField: string, val: string | undefined): void => {
      if (val === undefined) return;
      args.push(val);
      where.push(`${sqlField} = $${args.length}`);
    };
    push("doc->>'customerCode'", asString(q.customerCode));
    push("doc->>'projectCode'", asString(q.projectCode));
    push("doc->>'docType'", asString(q.docType));
    push("doc->>'status'", asString(q.status));

    const whereSql = where.join(' and ');
    const totalRow = await pool.query<{ c: string }>(
      `select count(*)::text as c from records_data where ${whereSql}`, args,
    );
    const rows = await pool.query<{ doc: Doc }>(
      `select doc from records_data where ${whereSql}
        order by updated_at desc, key asc
        limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize],
    );
    const total = Number(totalRow.rows[0]?.c ?? 0);
    return { items: rows.rows.map((r) => r.doc), total, reason: total === 0 ? '客户确认记录按需求行只读展示；本域不产生确认数据（已确认订单在订单域，客户工程资料确认在 wlmz 链路）' : '' };
  });

  routes.set('POST page/customerConfirm/confirm', async (input: unknown) => {
    const boxed = input as { body?: unknown } | undefined;
    const body = (boxed?.body ?? input) as
      { docId?: unknown; requestId?: unknown; remark?: unknown } | undefined;

    const docId = asString(body?.docId);
    const requestId = asString(body?.requestId);
    if (docId === undefined) throw fail('E_INVALID_DOC_ID', '请先选择要确认的文件');
    if (requestId === undefined) throw fail('E_INVALID_REQUEST_ID', '本次提交缺少提交编号，请刷新页面后重试');

    const tenantId = currentTenantId();
    const store = storeOf(pool);

    // 幂等短路：同 requestId 直接回放
    const idem = await store.get<{ response: unknown }>(KIND_IDEM, requestId);
    if (idem !== undefined) {
      const prev = idem.doc.response as Record<string, unknown>;
      return { ...prev, replayed: true };
    }

    const cur = await store.get<Doc>(KIND_DOC, docId);
    if (cur === undefined) throw fail('E_DOC_NOT_FOUND', '所选客户工程资料不存在', 404);
    if (cur.doc.status === 'CONFIRMED') {
      const same = { docId, status: 'CONFIRMED', confirmedAt: cur.doc.confirmedAt ?? null, replayed: true };
      await store.put(KIND_IDEM, requestId, { response: same });
      return same;
    }

    const nextVersion = String(Number(cur.doc.version ?? '0') + 1);
    const confirmedAt = new Date().toISOString();
    const patched = await store.patch<Doc>(KIND_DOC, docId, String(cur.doc.version ?? '0'), (d) => ({
      ...d,
      status: 'CONFIRMED',
      version: nextVersion,
      confirmedAt,
      updatedAt: confirmedAt,
    }));
    if (patched === undefined) throw fail('E_VERSION_CONFLICT', '版本冲突，请重试', 409);

    const response = { docId, status: 'CONFIRMED', confirmedAt, version: nextVersion, replayed: false };
    await store.put(KIND_IDEM, requestId, { response });
    return response;
  });

  return routes;
}

interface PageError extends Error {
  code: string;
  status: number;
}

function fail(code: string, message: string, status = 400): PageError {
  const e = new Error(message) as PageError;
  e.code = code;
  e.status = status;
  e.name = 'PageError';
  return e;
}
