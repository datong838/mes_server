// customer-engagement.page.ts —— 客户工程 10 步动作链路（P16 §43，2026-12-14）
//
// ## 业务定位（新 MES 设计意图）
// 老库只有「孤点」：22 份送审文档（legacy.full.docFileDetails）躺在库里，没有
// 客户字段、没有回复、没有流转记录——链路从未被走过。新 MES 为每个文档建立
// 「送审 → 客户确认 → 授权管理」的 10 步链路，每步挂岗位、可人工干预、留痕。
//
// ## 三条设计决策（用户 2026-12-14 21:13 定）
// 1. 每个节点有对应岗位（销售 / 技术岗）。岗位是「谁该办」的引导，不是权限闸。
// 2. 依赖是**软依赖**：跳步不拒绝（不 409）。想跳，必须填「责任声明」
//    （responsibilityNote）——只要人愿意承担责任，就可以往下走；声明原话留痕。
// 3. 事件流 append-only：每步一条记录（动作、工号、时间、说明、是否跳步、
//    责任声明），永不覆盖，可完整回放链路。
//
// ## 动作定义（①→⑩，apply 是分水岭：之前是确认过程，之后是授权管理）
//   freeze    ① 冻结送审资料包       岗位：技术岗   正常前置：无（起点）
//   response  ② 登记客户原回复       岗位：销售     正常前置：freeze
//   verify    ③ 核验客户响应         岗位：技术岗   正常前置：response
//   evaluate  ④ 评价一项客户条件     岗位：销售     正常前置：verify
//   apply     ⑤ 采用已核证决定       岗位：销售     正常前置：evaluate
//   caseControl      ⑥ 办理案件限制   岗位：销售     正常前置：apply
//   activate         ⑦ 启用已核证授权 岗位：技术岗   正常前置：apply
//   authorityControl ⑧ 办理授权限制   岗位：销售     正常前置：activate
//   claim     ⑨ 登记客户授权声明     岗位：销售     正常前置：activate
//   qualify   ⑩ 独立核验客户授权     岗位：技术岗   正常前置：claim
//
// ## 数据源（2026-12-14 21:4x 修正：P16 §44）
//   docId = 老表 wlmz 的型号码（wlxh，905 行全唯一），一条 = 一份客户产品资料
//   （型号 wlmc / 客户 khmc+khdm / 客户产品名 khcpmc / 材质 t_bjcz / 颜色 iColor）。
//   最初版本误用了 docFileDetails（22 行企业计量体系认证文件：江苏省计量保证确认
//   规范/内审报告等——与客户确认业务无关，属质量体系域），已换掉。
//   · `customer-engineering` 端点（quote-supplier.page.ts）读同一 wlmz 表，
//     是本链路列表的同源；两处口径一致。
//   · `page/customerConfirm/*`（final-closing 版）读写 docFileDetails+customerConfirm kind，
//     语义错位（把体系文件当客户确认单），本链路不再使用；其修正另行登记。
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

const KIND_EVENT = 'customerEngagement';
const KIND_DOC = 'legacy.full.wlmz';

export const CUSTOMER_ENGAGEMENT_PAGES = [
  { path: 'page/customerEngagement/list', method: 'GET', kind: 'query' },
  { path: 'page/customerEngagement/{}/timeline', method: 'GET', kind: 'query' },
  { path: 'page/customerEngagement/{}/action', method: 'POST', kind: 'command' },
] as const;

/** 动作注册表：顺序即链路顺序（①→⑩）。 */
const ACTIONS = [
  { key: 'freeze', no: 1, label: '冻结送审资料包', role: '技术岗', prev: null as string | null },
  { key: 'response', no: 2, label: '登记客户原回复', role: '销售', prev: 'freeze' },
  { key: 'verify', no: 3, label: '核验客户响应', role: '技术岗', prev: 'response' },
  { key: 'evaluate', no: 4, label: '评价一项客户条件', role: '销售', prev: 'verify' },
  { key: 'apply', no: 5, label: '采用已核证决定', role: '销售', prev: 'evaluate' },
  { key: 'caseControl', no: 6, label: '办理案件限制', role: '销售', prev: 'apply' },
  { key: 'activate', no: 7, label: '启用已核证授权', role: '技术岗', prev: 'apply' },
  { key: 'authorityControl', no: 8, label: '办理授权限制', role: '销售', prev: 'activate' },
  { key: 'claim', no: 9, label: '登记客户授权声明', role: '销售', prev: 'activate' },
  { key: 'qualify', no: 10, label: '独立核验客户授权', role: '技术岗', prev: 'claim' },
] as const;
type ActionKey = (typeof ACTIONS)[number]['key'];
const ACTION_MAP = new Map<string, (typeof ACTIONS)[number]>(ACTIONS.map((a) => [a.key, a]));

function storeOf(pool: Pool) {
  return createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
}

interface EventDoc {
  docId: string;
  action: string;
  actionNo: number;
  actionLabel: string;
  role: string;
  by: string;
  note: string;
  /** 跳步时的责任声明原话（依赖满足时为空） */
  responsibilityNote: string;
  skippedPrev: boolean;
  at: string;
}

/** 读一份文档的全部链路事件（按写入序号排序）。 */
async function loadEvents(pool: Pool, docId: string): Promise<Array<{ key: string; doc: EventDoc }>> {
  const store = storeOf(pool);
  const all = await store.list<EventDoc>(KIND_EVENT, { limit: 10000 });
  return all
    .filter((r) => r.doc.docId === docId)
    .sort((a, b) => (a.doc.at ?? '').localeCompare(b.doc.at ?? ''));
}

/** 校验 docId 真实存在（905 条客户产品资料在 wlmz，docId=型号码）。 */
async function ensureDoc(pool: Pool, docId: string): Promise<{ caption: string; flow: string }> {
  const hit = await pool.query<{ caption: string; flow: string }>(
    `select coalesce(doc->>'wlmc','') || '（' || coalesce(doc->>'khmc','客户未登记') || '）' caption,
            coalesce(doc->>'khcpmc','') flow
       from records_data where tenant_id=$1 and kind=$2 and key=$3 limit 1`,
    [currentTenantId(), KIND_DOC, docId],
  );
  if (hit.rowCount === 0) throw pageFail('DOC_NOT_FOUND', `客户产品资料 ${docId} 不存在（型号码）`, 404);
  return hit.rows[0]!;
}

export function createCustomerEngagementHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 链路总览：每份文档走到哪一步 ─────────────────────────────
  routes.set('GET page/customerEngagement/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 50)));
    const tenantId = currentTenantId();

    const docs = await pool.query<{
      key: string; caption: string; flow: string; state: string;
      customer: string; material: string; color: string; product: string;
    }>(
      `select key,
              coalesce(doc->>'wlmc','') caption,
              coalesce(doc->>'khcpmc','') product,
              coalesce(doc->>'khmc','') customer,
              coalesce(doc->>'t_bjcz','') material,
              coalesce(doc->>'iColor','') color,
              '' state
         from records_data where tenant_id=$1 and kind=$2 order by key limit 1000`,
      [tenantId, KIND_DOC],
    );
    const store = createJsonStore({ db: pool, tenantId, now: () => new Date() });
    const events = await store.list<EventDoc>(KIND_EVENT, { limit: 10000 });
    const byDoc = new Map<string, Array<{ doc: EventDoc }>>();
    for (const e of events) {
      const list = byDoc.get(e.doc.docId) ?? [];
      list.push(e);
      byDoc.set(e.doc.docId, list);
    }

    const items = docs.rows.map((d) => {
      const evts = (byDoc.get(d.key) ?? []).sort((a, b) => (a.doc.at ?? '').localeCompare(b.doc.at ?? ''));
      const doneKeys = new Set(evts.map((e) => e.doc.action));
      const last = evts[evts.length - 1]?.doc ?? null;
      const next = ACTIONS.find((a) => !doneKeys.has(a.key)) ?? null;
      return {
        docId: d.key,
        caption: d.caption,
        flow: d.flow,
        reviewState: d.state,
        product: d.product,
        customer: d.customer,
        material: d.material,
        color: d.color,
        stepsDone: doneKeys.size,
        lastAction: last ? { key: last.action, label: last.actionLabel, at: last.at, by: last.by } : null,
        nextAction: next ? { key: next.key, label: next.label, role: next.role } : null,
        complete: doneKeys.size >= ACTIONS.length,
      };
    });
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      actions: ACTIONS.map((a) => ({ key: a.key, no: a.no, label: a.label, role: a.role, prev: a.prev })),
      note: '客户工程 10 步链路（freeze→…→qualify），链路对象=客户产品资料（wlmz 905 条，'
        + 'docId=型号码）。老库只有资料本身，没有任何确认/授权过程记录——链路从本端点起记，append-only。',
    };
  });

  // ── 单份文档的链路时间线 ─────────────────────────────────────
  routes.set('GET page/customerEngagement/{}/timeline', async (input) => {
    const docId = str((input as { params?: Record<string, string> }).params?.['0']) ?? '';
    if (!docId) throw pageFail('E_INVALID_ID', '缺少 docId', 400);
    const doc = await ensureDoc(pool, docId);
    const evts = await loadEvents(pool, docId);
    const doneKeys = new Set(evts.map((e) => e.doc.action));
    const next = ACTIONS.find((a) => !doneKeys.has(a.key)) ?? null;
    return {
      docId,
      caption: doc.caption,
      product: doc.flow,
      events: evts.map((e) => e.doc),
      stepsDone: doneKeys.size,
      nextAction: next ? { key: next.key, label: next.label, role: next.role } : null,
      complete: doneKeys.size >= ACTIONS.length,
    };
  });

  // ── 办理一步（软依赖：跳步要责任声明） ───────────────────────
  routes.set('POST page/customerEngagement/{}/action', async (input) => {
    const params = (input as { params?: Record<string, string> }).params ?? {};
    const docId = str(params['0']) ?? '';
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const actionKey = str(body.action) ?? '';
    if (!docId) throw pageFail('E_INVALID_ID', '缺少 docId', 400);
    const action = ACTION_MAP.get(actionKey);
    if (!action) {
      throw pageFail('E_BAD_FIELD', `action 非法（${actionKey}），可选：${ACTIONS.map((a) => a.key).join('/')}`, 400);
    }
    const by = str(body.by) ?? '';
    const note = str(body.note) ?? '';
    if (!by) throw pageFail('E_MISSING_FIELD', '缺少办理人工号（by）——每一步必须有人担责', 400);
    if (!note) throw pageFail('E_MISSING_FIELD', '缺少办理说明（note）', 400);

    await ensureDoc(pool, docId);
    const evts = await loadEvents(pool, docId);
    const doneKeys = new Set(evts.map((e) => e.doc.action));
    if (doneKeys.has(actionKey)) {
      const prev = evts.find((e) => e.doc.action === actionKey)!.doc;
      return { docId, action: actionKey, replayed: true, at: prev.at, by: prev.by };
    }

    // 软依赖：正常前置没做 → 不拒绝，但责任声明必填（原话留痕）
    const skipped = action.prev != null && !doneKeys.has(action.prev);
    const responsibilityNote = skipped ? (str(body.responsibilityNote) ?? '') : '';
    if (skipped && !responsibilityNote) {
      throw pageFail(
        'E_NEED_RESPONSIBILITY',
        `「${action.label}」的正常前置「${ACTION_MAP.get(action.prev!)?.label}」尚未办理。`
        + '系统不冻结链路：愿意承担跳步责任就填 responsibilityNote（责任声明原话）继续。',
        400,
      );
    }

    const doc: EventDoc = {
      docId, action: actionKey, actionNo: action.no, actionLabel: action.label,
      role: action.role, by, note, responsibilityNote, skippedPrev: skipped,
      at: new Date().toISOString(),
    };
    const id = `${docId}:${actionKey}:${Date.now()}`;
    const store = storeOf(pool);
    await store.insert(KIND_EVENT, id, doc);
    // apply ⑤ 联动确认状态（与 final-closing 的 confirm 同 kind，快速通道两不误）
    if (actionKey === 'apply') {
      const exists = await store.get(KIND_CONFIRM_KIND, docId);
      if (!exists) {
        await store.insert(KIND_CONFIRM_KIND, docId, {
          docId, status: 'CONFIRMED', confirmedBy: by, confirmedAt: doc.at,
          via: 'customerEngagement/apply', _legacyRef: { kind: KIND_DOC, key: docId, note: 'wlmz 客户产品资料的确认联动' },
        });
      }
    }
    return { ...doc, replayed: false };
  });

  return routes;
}

// apply 联动写「已确认」状态用的 kind（与 final-closing 的 customerConfirm 一致）
const KIND_CONFIRM_KIND = 'customerConfirm';
