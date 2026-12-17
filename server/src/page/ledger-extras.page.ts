/**
 * ledger-extras.page.ts —— 最后 6 条"有真实数据、还没做"的单据动作
 *
 *   edit_rkdgj     材料入库单工具（clrkdml 4,610 / clrkdnr 9,808）
 *   edit_sclzfk    生产领用扣款（clrkdnr）
 *   edit_wlfl      物料分类回写（clrkdnr.sffl + cldm→cllbdm）
 *   edit_mjshd     模具入库审核（clshdml 2,142 / clshdnr 2,642）
 *   edit_wlkqcye   往来款项期初（wlkqcye 21）
 *   edit_yfwlztz   应付往来调整（yfwlztz 77）
 *
 * ## 为什么这 6 条一直没做
 * 它们都不是"独立单据"，而是挂在别人单据上的**附属动作**（改单、扣款、回写、审核、期初、调整），
 * 第 5 步的页面级接口覆盖不到，第 2 步的动作清单里才看得到。
 *
 * ## 数据实测（决定实现到什么程度）
 *   clrkdml 4,610 / clrkdnr 9,808：`rkdh` 单号 + `jzzt`(记账状态) + `rkdzt`(入库状态) + `rkly`(来源)
 *     `sffl`（是否分类）实测 **9,808 行全是 '01'（都标了已分类）**，但 `cllbdm` **0 行有值** ——
 *     分类信息从来只存在物料主数据 `pubclxx.cllb` 里，入库行靠物料编号关联。所以"分类回写"的
 *     真实做法是**从 pubclxx.cllb 取分类**（不是从 clrkdnr.cllbdm），本模块按此实现。
 *     `accFlag/accDate/accUser` 是记账痕迹
 *   clshdml 2,142 / clshdnr 2,642：`shdh` 单号 + `mjzt`(模具状态) + `testCount`(试模次数) + `ydcl`(硬度)
 *   wlkqcye 21 行：`khdm`/`wllx`/`zmye`(账面)/`wjsye`(未结算)/`hl`
 *   yfwlztz 77 行：`je`/`kpje`(开票金额)/`wllx`/`yy`(原因码)/`zdrq`/`bz`
 *
 * 三条不猜的边界：
 *   ① `jzzt`/`rkdzt`/`mjzt`/`yy` 的取值语义库内无字典 → 一律 `xxxRaw` 原样透出
 *   ② 扣款、分类回写、期初调整**都写新 kind**（overlay 思路），legacy 不动
 *   ③ 审核类动作只推进新 kind 的状态，不假装改写老单审核标记（老单没有审核人字段）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface LedgerRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const LEDGER_EXTRAS_PAGES: LedgerRouteDef[] = [
  // 入库单工具
  { path: 'inbound/orders/{}', method: 'GET', kind: 'query' },
  { path: 'inbound/orders/{}/recalculate', method: 'POST', kind: 'command' },
  // 生产领用扣款
  { path: 'inbound/deductions', method: 'GET', kind: 'query' },
  { path: 'inbound/orders/{}/deductions', method: 'POST', kind: 'command' },
  // 物料分类回写
  { path: 'inbound/orders/{}/classify', method: 'POST', kind: 'command' },
  // 模具入库审核
  { path: 'audits/mold-inbound', method: 'GET', kind: 'query' },
  { path: 'audits/mold-inbound/{}/approve', method: 'POST', kind: 'command' },
  { path: 'audits/mold-inbound/{}/reject', method: 'POST', kind: 'command' },
  // 往来期初
  { path: 'finance/opening-balance', method: 'GET', kind: 'query' },
  { path: 'finance/opening-balance', method: 'POST', kind: 'command' },
  // 应付调整
  { path: 'finance/payable-adjustment', method: 'GET', kind: 'query' },
  { path: 'finance/payable-adjustment', method: 'POST', kind: 'command' },
];

export const KIND_INBOUND_DEDUCTION = 'inboundLineDeduction';
export const KIND_MOLD_AUDIT = 'moldInboundAudit';
export const KIND_AR_OPENING = 'arOpeningBalance';
export const KIND_AP_ADJUST = 'payableAdjustment';

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createLedgerExtrasHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const loadInbound = async (rkdh: string) => {
    const head = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdml' and btrim(doc->>'rkdh')=$2 limit 1`,
      [currentTenantId(), rkdh]);
    if (!head.rowCount) throw pageFail('NOT_FOUND', `入库单 ${rkdh} 不存在（clrkdml）`, 404);
    const lines = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdnr' and btrim(doc->>'rkdh')=$2
        order by (doc->>'cx')::int nulls last`, [currentTenantId(), rkdh]);
    return { head: head.rows[0].doc, lines: lines.rows.map((r) => r.doc) };
  };

  // ── 1) 入库单工具：单头 + 行 + 一致性检查 ────────────────────
  routes.set('GET inbound/orders/{}', async (input) => {
    const rkdh = need(paramsOf(input)['0'], 'rkdh');
    const { head, lines } = await loadInbound(rkdh);
    let lineAmount = 0;
    let lineTax = 0;
    for (const l of lines) {
      lineAmount += n(l.je);
      lineTax += n(l.se);
    }
    const headAmount = n(head.je);
    const store = storeOf();
    const deductions = await store.list<Record<string, unknown>>(KIND_INBOUND_DEDUCTION, { limit: 5000 });
    const dedOfThis = deductions.filter((d) => String((d.doc as { rkdh?: string }).rkdh ?? '') === rkdh);
    const deductedTotal = dedOfThis.reduce((s, d) => s + n((d.doc as { amount?: unknown }).amount), 0);
    return {
      rkdh,
      supplier: String(head.gysdm ?? ''),
      receivedAt: String(head.rksj ?? ''),
      storageRaw: String(head.rkdzt ?? ''),   // 值域无字典，原样
      bookedRaw: String(head.jzzt ?? ''),     // 记账状态，原样
      sourceRaw: String(head.rkly ?? ''),
      handler: String(head.jsr ?? ''),
      headAmount: round2(headAmount),
      lineAmount: round2(lineAmount),
      lineTax: round2(lineTax),
      // 差额 = 单头金额 - 行合计。老系统允许不等（运费/杂费记在单头），所以只提示不拒绝
      difference: round2(headAmount - lineAmount),
      lineCount: lines.length,
      deductions: dedOfThis.map((d) => ({ id: d.key, ...d.doc })),
      deductedTotal: round2(deductedTotal),
      netAmount: round2(lineAmount - deductedTotal),
      lines: lines.map((l, i) => ({
        lineNo: n(l.cx, i + 1),
        materialCode: String(l.cldm ?? ''),
        batchNo: String(l.ph ?? ''),
        qty: n(l.sl),
        uomQty: n(l.hssl),
        unitPrice: n(l.dj),
        amount: round2(n(l.je)),
        tax: round2(n(l.se)),
        taxRate: n(l.tax),
        classifiedFlag: String(l.sffl ?? ''),  // 01 = 已分类
        purchaseOrderNo: String(l.cgdh ?? ''),
        accFlag: l.accFlag ?? null,
      })),
    };
  });

  // 单头金额重算（老 rkdgj 的核心：把行合计回写单头）
  routes.set('POST inbound/orders/{}/recalculate', async (input) => {
    const rkdh = need(paramsOf(input)['0'], 'rkdh');
    const b = bodyOf(input);
    const { head, lines } = await loadInbound(rkdh);
    let amount = 0;
    let tax = 0;
    for (const l of lines) {
      amount += n(l.je);
      tax += n(l.se);
    }
    const store = storeOf();
    const key = `recalc:${rkdh}`;
    const prev = await store.get<Record<string, unknown>>('inboundRecalc', key);
    const doc = {
      rkdh,
      headAmountBefore: round2(n(head.je)),
      headAmountAfter: round2(amount),
      taxAfter: round2(tax),
      differenceBefore: round2(n(head.je) - amount),
      lineCount: lines.length,
      dryRun: str(b.dryRun) === '1',
      at: new Date().toISOString(), by: currentTenantId(),
      version: String(Number(prev?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.clrkdml', key: rkdh },
    };
    // 老单只读：这里只记录"应为多少"，不写回 legacy（要真改金额请走新入库单）
    await store.put('inboundRecalc', key, doc);
    return {
      ...doc,
      note: '老单只读：仅记录重算结果与差额，不写回 clrkdml.je',
    };
  });

  // ── 2) 生产领用扣款（clrkdnr 上的附属动作）───────────────────
  routes.set('GET inbound/deductions', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_INBOUND_DEDUCTION];
    for (const [f, v] of [['rkdh', str(query?.rkdh)], ['materialCode', str(query?.materialCode)]] as const) {
      if (v === undefined) continue;
      args.push(v);
      where.push(`doc->>'${f}' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${whereSql} order by updated_at desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const sum = rows.rows.reduce((s, r) => s + n((r.doc as { amount?: unknown }).amount), 0);
    return {
      items: rows.rows.map((r) => ({ id: r.key, ...r.doc })),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
      pageAmountSum: round2(sum),
    };
  });

  routes.set('POST inbound/orders/{}/deductions', async (input) => {
    const rkdh = need(paramsOf(input)['0'], 'rkdh');
    const b = bodyOf(input);
    const materialCode = need(str(b.materialCode), 'materialCode');
    const amount = n(b.amount);
    if (amount === 0) throw pageFail('INVALID_AMOUNT', 'amount 不能为 0', 400);
    const { lines } = await loadInbound(rkdh);
    const hit = lines.find((l) => String(l.cldm ?? '') === materialCode);
    if (!hit) throw pageFail('LINE_NOT_FOUND', `入库单 ${rkdh} 没有物料 ${materialCode} 的行`, 404);
    const store = storeOf();
    const key = `${rkdh}:${materialCode}`;
    const prev = await store.get<Record<string, unknown>>(KIND_INBOUND_DEDUCTION, key);
    const doc = {
      rkdh, materialCode,
      amount: round2(amount),
      reason: need(str(b.reason), 'reason'),
      // 扣款不得超过该物料入库金额（老系统无校验，扣成负数也没人管）
      lineAmount: round2(n(hit.je)),
      at: new Date().toISOString(), by: currentTenantId(),
      version: String(Number(prev?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.clrkdnr', key: `${rkdh}#${String(hit.cx)}` },
    };
    if (Math.abs(amount) > n(hit.je) && n(hit.je) > 0) {
      throw pageFail('OVER_DEDUCT', `扣款 ${amount} 超过该行入库金额 ${String(hit.je)}`, 409);
    }
    await store.put(KIND_INBOUND_DEDUCTION, key, doc);
    return { ...doc, id: key };
  });

  // ── 3) 物料分类回写（clrkdnr.sffl + cldm→cllbdm）─────────────
  routes.set('POST inbound/orders/{}/classify', async (input) => {
    const rkdh = need(paramsOf(input)['0'], 'rkdh');
    const b = bodyOf(input);
    const { lines } = await loadInbound(rkdh);
    if (lines.length === 0) throw pageFail('EMPTY_LINES', `入库单 ${rkdh} 没有明细行`, 404);
    const store = storeOf();

    // 分类可以逐行给（materials: [{materialCode, categoryCode}]），不给就用老行的 cllbdm
    const given = new Map<string, string>();
    if (Array.isArray(b.materials)) {
      for (const m of b.materials as Record<string, unknown>[]) {
        const code = str(m.materialCode);
        const cat = str(m.categoryCode);
        if (code && cat) given.set(code, cat);
      }
    }
    const results: Array<Record<string, unknown>> = [];
    for (const [i, l] of lines.entries()) {
      const code = String(l.cldm ?? '');
      if (!code) continue;
      // 分类来源顺序：调用方指定 → 行上的 cllbdm（实测 0 行有值）→ 物料主数据 pubclxx.cllb（真实来源）
      let cat = given.get(code) ?? String(l.cllbdm ?? '');
      let categorySource = cat ? 'requestOrLine' : '';
      if (!cat) {
        const m = await pool.query<{ cllb: string }>(
          `select coalesce(doc->>'cllb','') cllb from records_data
            where tenant_id=$1 and kind='legacy.full.pubclxx' and doc->>'cldm'=$2 limit 1`,
          [currentTenantId(), code]);
        cat = m.rows[0]?.cllb ?? '';
        categorySource = cat ? 'materialMaster' : '';
      }
      if (!cat) {
        results.push({ materialCode: code, lineNo: n(l.cx, i + 1), skipped: 'NO_CATEGORY' });
        continue;
      }
      // 分类必须真实存在于 pubcllb（65 行）
      const ok = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data
          where tenant_id=$1 and kind='legacy.full.pubcllb' and doc->>'cllbdm'=$2`, [currentTenantId(), cat]);
      if (Number(ok.rows[0]?.c ?? 0) === 0) {
        results.push({ materialCode: code, lineNo: n(l.cx, i + 1), skipped: `CATEGORY_NOT_FOUND:${cat}` });
        continue;
      }
      // 回写到 masterOverlay（材料主数据的 cllb 字段），不动 pubclxx
      const ovKey = `material:${code}`;
      const cur = await store.get<Record<string, unknown>>('masterOverlay', ovKey);
      const patch = { ...((cur?.doc.patch as Record<string, unknown>) ?? {}), cllb: cat };
      await store.put('masterOverlay', ovKey, {
        type: 'material', code, action: cur?.doc.action === 'retire' ? 'retire' : 'update',
        origin: cur?.doc.origin ?? 'legacy',
        patch,
        base: cur?.doc.base ?? { cllb: l.cllbdm ?? null },
        version: String(Number(cur?.doc.version ?? 0) + 1),
        at: new Date().toISOString(), by: currentTenantId(),
        source: `classifyFromInbound:${rkdh}`,
      });
      results.push({ materialCode: code, lineNo: n(l.cx, i + 1), categoryCode: cat, categorySource, applied: true });
    }
    const applied = results.filter((r) => r.applied === true).length;
    return {
      rkdh, total: lines.length, applied,
      skipped: results.length - applied,
      results,
      note: 'clrkdnr.cllbdm 实测 0/9,808 有值、sffl 全为 01；分类取自 pubclxx.cllb 并回写 masterOverlay，legacy 不动',
    };
  });

  // ── 4) 模具入库审核（clshdml 2,142 / clshdnr 2,642）──────────
  routes.set('GET audits/mold-inbound', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const heads = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'clshdml',
      filters: [{ field: 'gysdm', value: str(query?.supplier) }],
      allowedFields: ['gysdm', 'shdh', 'rkms'] as const,
      keyword: { fields: ['shdh', 'gysdm', 'jsr'], value: str(query?.keyword) },
      orderBy: { field: 'rksj', dir: 'desc' },
      page, pageSize,
    });
    const nos = heads.items.map((h) => String(h.shdh ?? '').trim()).filter(Boolean);
    const lineCount = new Map<string, number>();
    if (nos.length) {
      const lr = await pool.query<{ shdh: string; c: string }>(
        `select btrim(doc->>'shdh') shdh, count(*)::text c from records_data
          where tenant_id=$1 and kind='legacy.full.clshdnr' and btrim(doc->>'shdh') = any($2::text[])
          group by 1`, [currentTenantId(), nos]);
      for (const row of lr.rows) lineCount.set(row.shdh, Number(row.c));
    }
    const store = storeOf();
    const audits = await store.list<Record<string, unknown>>(KIND_MOLD_AUDIT, { limit: 5000 });
    const auditMap = new Map(audits.map((a) => [a.key, a.doc]));
    const items = heads.items.map((h) => {
      const no = String(h.shdh ?? '').trim();
      const a = auditMap.get(no) as { status?: string; rejectReason?: string } | undefined;
      return {
        receiptNo: no,
        supplier: String(h.gysdm ?? ''),
        receivedAt: String(h.rksj ?? ''),
        handler: String(h.jsr ?? ''),
        amount: round2(n(h.je)),
        receiptModeRaw: String(h.rkms ?? ''),   // 无字典，原样
        lineCount: lineCount.get(no) ?? 0,
        auditStatus: a ? String(a.status ?? 'pending') : 'pending',
        rejectReason: a?.rejectReason ?? null,
      };
    });
    return {
      items, total: heads.total, page, pageSize,
      note: 'clshdml/clshdnr 无审核人字段，现有系统审核痕迹不可得；审核结论写新 kind moldInboundAudit',
    };
  });

  const moldAudit = (action: 'approve' | 'reject') => async (input: unknown) => {
    const receiptNo = need(paramsOf(input)['0'], 'receiptNo');
    const b = bodyOf(input);
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.clshdml' and btrim(doc->>'shdh')=$2`,
      [currentTenantId(), receiptNo]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `模具入库单 ${receiptNo} 不存在`, 404);
    if (action === 'reject' && !str(b.reason)) throw pageFail('MISSING_REASON', '驳回必须填 reason', 400);
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_MOLD_AUDIT, receiptNo);
    const to = action === 'approve' ? 'approved' : 'rejected';
    if (cur && String(cur.doc.status) === to) return { receiptNo, status: to, replayed: true };
    const doc = {
      receiptNo, status: to,
      ...(action === 'reject' ? { rejectReason: str(b.reason) } : {}),
      auditedAt: new Date().toISOString(), auditedBy: currentTenantId(),
      version: String(Number(cur?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.clshdml', key: receiptNo },
    };
    await store.put(KIND_MOLD_AUDIT, receiptNo, doc);
    return { ...doc, id: receiptNo };
  };
  routes.set('POST audits/mold-inbound/{}/approve', moldAudit('approve'));
  routes.set('POST audits/mold-inbound/{}/reject', moldAudit('reject'));

  // ── 5) 往来款项期初（wlkqcye 21 行）────────────────────────
  routes.set('GET finance/opening-balance', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'wlkqcye',
      filters: [{ field: 'khdm', value: str(query?.khdm) }],
      allowedFields: ['khdm', 'wllx'] as const,
      keyword: { fields: ['khdm', 'bz'], value: str(query?.keyword) },
      orderBy: { field: 'khdm' },
      page, pageSize,
    });
    const store = storeOf();
    const overlays = await store.list<Record<string, unknown>>(KIND_AR_OPENING, { limit: 5000 });
    const ovMap = new Map(overlays.map((o) => [o.key, o.doc]));
    const items = r.items.map((x) => {
      const key = `${String(x.khdm ?? '')}:${String(x.wllx ?? '')}`;
      const ov = ovMap.get(key);
      return {
        id: key,
        customerCode: String(x.khdm ?? ''),
        materialType: String(x.wllx ?? ''),
        bookBalance: round2(n(x.zmye)),
        unsettledBalance: round2(n(x.wjsye)),
        exchangeRate: n(x.hl, 1),
        remark: String(x.bz ?? ''),
        // 期初被调整过就显示调整后的值
        adjustedBalance: ov ? round2(n((ov as { newBalance?: unknown }).newBalance)) : null,
        adjustReason: ov ? (ov as { reason?: string }).reason ?? null : null,
      };
    });
    const totalBook = round2(items.reduce((s, x) => s + x.bookBalance, 0));
    return {
      items, total: r.total, page, pageSize,
      totalBookBalance: totalBook,
      note: '期初调整写新 kind arOpeningBalance，legacy wlkqcye 不动',
    };
  });

  routes.set('POST finance/opening-balance', async (input) => {
    const b = bodyOf(input);
    const customerCode = need(str(b.customerCode), 'customerCode');
    const materialType = str(b.materialType) ?? '01';
    const newBalance = n(b.newBalance);
    const reason = need(str(b.reason), 'reason');
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.wlkqcye' and doc->>'khdm'=$2 and doc->>'wllx'=$3 limit 1`,
      [currentTenantId(), customerCode, materialType]);
    if (!hit.rowCount) {
      throw pageFail('NOT_FOUND', `往来期初无 客户=${customerCode} 物料类型=${materialType} 的记录`, 404);
    }
    const store = storeOf();
    const key = `${customerCode}:${materialType}`;
    const cur = await store.get<Record<string, unknown>>(KIND_AR_OPENING, key);
    const doc = {
      customerCode, materialType,
      oldBalance: round2(n(hit.rows[0].doc.zmye)),
      newBalance: round2(newBalance),
      delta: round2(newBalance - n(hit.rows[0].doc.zmye)),
      reason,
      at: new Date().toISOString(), by: currentTenantId(),
      version: String(Number(cur?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.wlkqcye', key },
    };
    await store.put(KIND_AR_OPENING, key, doc);
    return { ...doc, id: key };
  });

  // ── 6) 应付往来调整（yfwlztz 77 行）────────────────────────
  routes.set('GET finance/payable-adjustment', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'yfwlztz',
      filters: [{ field: 'khdm', value: str(query?.customerCode ?? query?.khdm) }],
      allowedFields: ['khdm', 'wllx', 'yy'] as const,
      keyword: { fields: ['khdm', 'bz', 'djid'], value: str(query?.keyword) },
      orderBy: { field: 'zdrq', dir: 'desc' },
      page, pageSize,
    });
    const store = storeOf();
    const ours = await store.list<Record<string, unknown>>(KIND_AP_ADJUST, { limit: 5000 });
    return {
      items: r.items.map((x) => ({
        id: String(x._key ?? ''),
        customerCode: String(x.khdm ?? ''),
        materialType: String(x.wllx ?? ''),
        amount: round2(n(x.je)),
        invoicedAmount: round2(n(x.kpje)),
        reasonCodeRaw: String(x.yy ?? ''),      // 原因码无字典，原样
        documentNo: String(x.djid ?? ''),
        madeOn: String(x.zdrq ?? ''),
        madeBy: String(x.zdr ?? ''),
        remark: String(x.bz ?? ''),
        exchangeRate: n(x.hl, 1),
      })),
      total: r.total, page, pageSize,
      newAdjustments: ours.map((x) => ({ id: x.key, ...x.doc })),
      note: '老表 yfwlztz 77 行只读；新调整写 kind payableAdjustment',
    };
  });

  routes.set('POST finance/payable-adjustment', async (input) => {
    const b = bodyOf(input);
    const customerCode = need(str(b.customerCode), 'customerCode');
    const amount = n(b.amount);
    if (amount === 0) throw pageFail('INVALID_AMOUNT', 'amount 不能为 0', 400);
    const reason = need(str(b.reason), 'reason');
    // 客户必须真实存在（legacy 或新建 overlay）
    const c1 = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm'=$2`, [currentTenantId(), customerCode]);
    const c2 = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='masterOverlay' and doc->>'type'='customer'
          and doc->>'code'=$2 and doc->>'action'<>'retire'`, [currentTenantId(), customerCode]);
    if (Number(c1.rows[0]?.c ?? 0) === 0 && Number(c2.rows[0]?.c ?? 0) === 0) {
      throw pageFail('CUSTOMER_NOT_FOUND', `客户 ${customerCode} 不存在`, 404);
    }
    const store = storeOf();
    const adjustId = str(b.adjustId) ?? `AP-${customerCode}-${Date.now()}`;
    if (await store.has(KIND_AP_ADJUST, adjustId)) {
      throw pageFail('ALREADY_EXISTS', `应付调整 ${adjustId} 已存在`, 409);
    }
    const doc = {
      adjustId, customerCode,
      materialType: str(b.materialType) ?? '',
      amount: round2(amount),
      invoicedAmount: round2(n(b.invoicedAmount)),
      reason,
      documentNo: str(b.documentNo) ?? '',
      at: new Date().toISOString(), by: currentTenantId(), version: '1',
    };
    await store.insert(KIND_AP_ADJUST, adjustId, doc);
    return { ...doc, id: adjustId };
  });

  return routes;
}
