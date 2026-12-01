/**
 * cash-handoff.page.ts —— 资金交接（Frontend `CashHandoffService` 的真实现）
 *
 * 前端声明（`pages/d/cashHandoff/cashHandoff.tsx`）：
 *   loadPending(): Promise<CashHandoffBatch[]>
 *   submit(input: { batchId, countedAmount, remark?, requestId }): Promise<CashHandoffSubmitResult>
 *   computeDifference(batch, countedAmount): number      ← 纯前端计算，不需要后端
 *   CashHandoffBatch   { batchId, cashierId, cashierName, currency, expectedAmount, countedAmount|null, status, updatedAt }
 *   CashHandoffStatus  = 'PENDING' | 'CONFIRMED' | 'REJECTED'
 *   CashHandoffSubmitResult { batchId, status, difference, idempotentReplay }
 *
 * 老库对应数据：
 *   `hkhl` **1,601 行**（回款/付款：pjid 票据ID / khdm 客户 / je 金额 / fsrq 日期 / jsr 经手人
 *                        / initNoCancelAmt 初始未核销额 / auditState 审核状态）
 *
 * 映射：
 *   batchId        ← pjid（票据 ID；实测是 '10' 这种短号，不是 GUID）
 *   cashierId      ← jsr（经手人）
 *   cashierName    ← pubygxx.ygxm（关联 jsr）
 *   currency       ← 'CNY'（老表无币种列，`hl` 是汇率）
 *   expectedAmount ← initNoCancelAmt（初始未核销额；为空时退回 je）
 *   countedAmount  ← null（尚未清点）
 *   status         ← 'PENDING'（待交接）；`auditState` 已是 '01' 的视为已确认，不出现
 *
 * **幂等**：`submit` 带 `requestId`，同一 requestId 重复提交返回 `idempotentReplay:true` 且不重复写。
 * 这是前端 interface 明确要求的能力（老系统靠人工确认，没有幂等概念）。
 *
 * 路由：
 *   GET  /api/tnet/cash-handoffs/pending              待交接批次
 *   POST /api/tnet/cash-handoffs/{}/submit            提交清点结果
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface CashHandoffRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const CASH_HANDOFF_PAGES: CashHandoffRouteDef[] = [
  { path: 'cash-handoffs/pending', method: 'GET', kind: 'query' },
  { path: 'cash-handoffs/{}/submit', method: 'POST', kind: 'command' },
];

export const KIND_CASH_HANDOFF_SUBMISSION = 'cashHandoffSubmission';

export type CashHandoffStatus = 'PENDING' | 'CONFIRMED' | 'REJECTED';

export interface CashHandoffBatch {
  batchId: string;
  cashierId: string;
  cashierName: string;
  currency: string;
  expectedAmount: number;
  countedAmount: number | null;
  status: CashHandoffStatus;
  updatedAt: string;
}

interface SubmissionDoc {
  batchId: string;
  requestId: string;
  countedAmount: number;
  difference: number;
  remark?: string;
  status: CashHandoffStatus;
  submittedAt: string;
  version: string;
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

/** 差额 = 清点 - 应有（与前端 computeDifference 同口径） */
export function computeDifference(expectedAmount: number, countedAmount: number): number {
  const r = Math.round((countedAmount - expectedAmount) * 100) / 100;
  return r === 0 ? 0 : r;   // 消掉 -0（0.1+0.2-0.3 会算出 -1e-17 → -0）
}

export function createCashHandoffHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('GET cash-handoffs/pending', async (input) => {
    const q = queryOf(input);
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50)));
    const r = await pool.query(
      `select h.key, h.doc,
              (select e.doc->>'ygxm' from records_data e
                where e.tenant_id=h.tenant_id and e.kind='legacy.full.pubygxx'
                  and e.doc->>'ygdm' = h.doc->>'jsr' limit 1) name
         from records_data h
        where h.tenant_id=$1 and h.kind='legacy.full.hkhl'
          and coalesce(h.doc->>'auditState','00') <> '01'
        order by coalesce(h.doc->>'fsrq','') desc, h.key
        limit $2`,
      [currentTenantId(), limit]);

    // 已提交的批次（新实体）覆盖状态与清点数
    const subs = await pool.query(
      `select doc from records_data where tenant_id=$1 and kind=$2`,
      [currentTenantId(), KIND_CASH_HANDOFF_SUBMISSION]);
    const subMap = new Map<string, SubmissionDoc>();
    for (const s of subs.rows) subMap.set((s.doc as SubmissionDoc).batchId, s.doc as SubmissionDoc);

    const items: CashHandoffBatch[] = r.rows.map((x) => {
      const d = x.doc as Record<string, unknown>;
      const batchId = String(d.pjid ?? '').trim();
      const jsr = String(d.jsr ?? '').trim();
      const expected = Number(d.initNoCancelAmt ?? 0) || Number(d.je ?? 0);
      const sub = subMap.get(batchId);
      return {
        batchId,
        cashierId: jsr,
        // `hkhl.jsr` 混用两种值（实测）：姓名文本 1,212 行（徐沁琳×1203 / 薛燕萍×9）+ 员工代码 389 行。
        // 能查到员工就用姓名，查不到说明 jsr 本身就是姓名，直接展示。
        cashierName: String(x.name ?? '').trim() || jsr,
        currency: 'CNY',
        expectedAmount: Math.round(expected * 100) / 100,
        countedAmount: sub ? sub.countedAmount : null,
        status: sub ? sub.status : 'PENDING',
        updatedAt: String(sub?.submittedAt ?? d.fsrq ?? ''),
      };
    });
    // 只返回仍待处理的（已 CONFIRMED 的不再出现在待办里）
    const pending = items.filter((x) => x.status === 'PENDING');
    // total 要的是**待办总数**，不是本页条数（第一版传了 limit=3 就返回 total=3，是错的）
    const totalRow = await pool.query(
      `select count(*)::int c from records_data h
        where h.tenant_id=$1 and h.kind='legacy.full.hkhl'
          and coalesce(h.doc->>'auditState','00') <> '01'
          and not exists (select 1 from records_data s
                 where s.tenant_id=h.tenant_id and s.kind=$2
                   and s.doc->>'batchId' = btrim(h.doc->>'pjid'))`,
      [currentTenantId(), KIND_CASH_HANDOFF_SUBMISSION]);
    return {
      items: pending,
      total: totalRow.rows[0].c,
      returned: pending.length,
      source: 'legacy.full.hkhl',
    };
  });

  routes.set('POST cash-handoffs/{}/submit', async (input) => {
    const batchId = need(paramsOf(input)['0'], 'batchId');
    const b = bodyOf(input);
    const requestId = need(str(b.requestId), 'requestId');
    const countedRaw = b.countedAmount;
    if (countedRaw === undefined || countedRaw === null) {
      throw pageFail('MISSING_FIELD', '缺少 countedAmount', 400);
    }
    const countedAmount = Number(countedRaw);
    if (!Number.isFinite(countedAmount) || countedAmount < 0) {
      throw pageFail('INVALID_AMOUNT', 'countedAmount 必须是非负数字', 400);
    }

    const store = storeOf();
    // 幂等：同一 requestId 直接回放
    const replayKey = `${batchId}#${requestId}`;
    const prev = await store.get<SubmissionDoc>(KIND_CASH_HANDOFF_SUBMISSION, replayKey);
    if (prev) {
      return {
        batchId, status: prev.doc.status, difference: prev.doc.difference,
        idempotentReplay: true,
      };
    }

    const h = await pool.query(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl' and btrim(doc->>'pjid')=btrim($2) limit 1`,
      [currentTenantId(), batchId]);
    if (!h.rowCount) throw pageFail('NOT_FOUND', `待交接批次 ${batchId} 不存在`, 404);
    const d = h.rows[0].doc as Record<string, unknown>;
    const expected = Number(d.initNoCancelAmt ?? 0) || Number(d.je ?? 0);
    const difference = computeDifference(expected, countedAmount);

    const now = new Date().toISOString();
    const doc: SubmissionDoc = {
      batchId, requestId, countedAmount, difference,
      remark: str(b.remark),
      status: 'CONFIRMED',
      submittedAt: now, version: '1',
    };
    await store.insert<SubmissionDoc>(KIND_CASH_HANDOFF_SUBMISSION, replayKey, doc);
    return { batchId, status: doc.status, difference, idempotentReplay: false };
  });

  return routes;
}
