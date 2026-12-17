/**
 * mold-tooling.page.ts —— 模具 / 工装域 14 条"前端已写死、后端空着"的路径
 *
 * 覆盖：
 *   mold-custody              模具保管交接
 *   mold/life                 模具寿命（使用次数 vs 寿命上限）
 *   mold-retirement           模具退役评估
 *   mold/trial/page           试模记录
 *   mold/accept               模具验收
 *   mold/adaptation           模具改造
 *   mold/handoff/list|detail|accept  模具交接（列表/详情/接收）
 *   mold/identity             模具身份档案
 *   tooling                   工装旅程（交接 + 保养 + 统计）
 *   tooling/lifecycle         工装生命周期
 *   tooling-task-route        模具任务路由
 *
 * ## 真实数据（实测）
 *   `mjsyjl` 6,805 行 = 模具使用记录：mjbh 模具号 / cldm 物料 / mjzt 状态 / rbdh 日报号 /
 *                        zdrq 使用日 / factMz 实际模数 / produceWeight 产量(吨)
 *   `modelInOut` 169 行 = 模具出入库：mjbh / inorout(方向) / fsrq / khdm / djhm / fxyy
 *
 * ## 一条不能绕开的现实
 *   `mjsyjl.mjzt` 有 01/02/03/08/13/14 六种值，**库内没有字典表**。
 *   所以本模块所有 status 字段都同时给 `statusRaw`（原值）和 `statusMappingMissing: true`，
 *   `status` 只做能确证的一件事：**该模具是否有出入库未归还记录**（modelInOut.inorout）——
 *   这是唯一有明确语义的方向位。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface MoldRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const MOLD_TOOLING_PAGES: MoldRouteDef[] = [
  { path: 'mold-custody', method: 'GET', kind: 'query' },
  { path: 'mold/life', method: 'GET', kind: 'query' },
  { path: 'mold-retirement', method: 'GET', kind: 'query' },
  { path: 'mold-retirement/evaluate', method: 'POST', kind: 'command' },
  { path: 'mold/trial/page', method: 'GET', kind: 'query' },
  { path: 'mold/accept', method: 'POST', kind: 'command' },
  { path: 'mold/adaptation', method: 'POST', kind: 'command' },
  { path: 'mold/handoff/list', method: 'GET', kind: 'query' },
  { path: 'mold/handoff/detail', method: 'GET', kind: 'query' },
  { path: 'mold/handoff/accept', method: 'POST', kind: 'command' },
  { path: 'mold/identity', method: 'GET', kind: 'query' },
  { path: 'tooling', method: 'GET', kind: 'query' },
  { path: 'tooling/lifecycle', method: 'GET', kind: 'query' },
  { path: 'tooling/records', method: 'GET', kind: 'query' },
  { path: 'tooling-task-route', method: 'GET', kind: 'query' },
];

export const KIND_MOLD_HANDOFF = 'moldHandoff';
export const KIND_MOLD_ACCEPT = 'moldAcceptance';
export const KIND_MOLD_ADAPT = 'moldAdaptation';
export const KIND_MOLD_RETIRE = 'moldRetirementEvaluation';
export const KIND_MOLD_TRIAL = 'moldTrialRecord';

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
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

const round2 = (x: number): number => Math.round(x * 100) / 100;

/** 模具使用聚合（mjsyjl 6,805 行按模具号汇总，一次查完缓存）。 */
async function moldUsageMap(pool: Pool): Promise<Map<string, {
  uses: number; shots: number; tons: number; first: string; last: string; material: string; stateRaw: string;
}>> {
  const r = await pool.query<{ mjbh: string; uses: string; shots: string; tons: string; first: string; last: string; mat: string; st: string }>(
    `select coalesce(doc->>'mjbh','') mjbh,
            count(*)::text uses,
            coalesce(sum(nullif(doc->>'factMz','')::numeric),0)::text shots,
            coalesce(sum(nullif(doc->>'produceWeight','')::numeric),0)::text tons,
            min(coalesce(doc->>'zdrq','')) first,
            max(coalesce(doc->>'zdrq','')) last,
            max(coalesce(doc->>'cldm','')) mat,
            max(coalesce(doc->>'mjzt','')) st
       from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl'
      group by 1
      -- F26/P6：最近使用的模具在前（原先无排序，库返回顺序=老数据优先）
      order by max(coalesce(doc->>'zdrq','')) desc nulls last`, [currentTenantId()]);
  return new Map(r.rows.map((x) => [x.mjbh, {
    uses: Number(x.uses), shots: Number(x.shots), tons: Number(x.tons),
    first: x.first, last: x.last, material: x.mat, stateRaw: x.st,
  }]));
}

export function createMoldToolingHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const assertMold = async (moldCode: string): Promise<void> => {
    const r = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.mjsyjl' and doc->>'mjbh'=$2`,
      [currentTenantId(), moldCode]);
    if (Number(r.rows[0]?.c ?? 0) === 0) {
      throw pageFail('MOLD_NOT_FOUND', `模具 ${moldCode} 不在使用记录（mjsyjl）中`, 404);
    }
  };

  // ── 1) 模具保管交接（老 modelInOut 169 行 + 新交接单）─────────
  /**
   * 模具外发加工台账（mold-custody）
   *
   * 这页原来叫「模具保管交接」，按"谁交给谁"建模 —— 但老库 `modelInOut` 根本没有交接人字段，
   * 只有 `khdm`（外协单位）和 `jsr`（接收人代码）。核实后改定为**外发加工台账**：
   * 哪付模具、发给哪家外协、为什么发（改模/设变/烧焊）、花了多少、什么时候回来。
   *
   * 数据事实（2026-12-04 实测 169 行 / 138 付模具）：
   *   · `khdm` 169/169 命中 pubkhxx，且**全是 khlb=02**（外协供应商），4 家。
   *   · `fxyy`（发修原因）169/169 有值，其中「客户设变」类占大头：
   *     客户设变 38 / 客户设变改模 16 / 客户设变截面变更 12 / 客户设变开口加大 6 …
   *   · `amount` 137/169 有值，合计 56,880。
   *   · `finishDate` 167/169 有值 —— 2 付还没回来。
   *   · `inorout` 169 行全是 1，值域无字典，所以不再用它判"出/入"（原来把全部标成 OUT）。
   *
   * 分类规则（页面上写明）：原因含「客户」→ customer；含 不良/断裂/磨损/维修/返修 → quality；
   * 其余 → other。这是按文本归的类，不是字典结论。
   */
  routes.set('GET mold-custody', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const moldCode = str(query?.moldCode)?.trim() ?? '';
    const customerCode = str(query?.customerCode)?.trim() ?? '';
    const keyword = str(query?.keyword)?.trim() ?? '';
    // all / customer=客户设变 / quality=质量返修 / open=未回厂
    const view = ['customer', 'quality', 'open'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';

    const raw = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.modelInOut'
        order by left(coalesce(doc->>'fsrq',''),10) desc`, [tenantId]);

    const nameR = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code, coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const nameMap = new Map(nameR.rows.map((x) => [x.code, x.name]));

    /**
     * 模具 → 型材 → 客户：`modelInOut.mjdm` 就是 `wlmz.wlxh`（型材代码）。
     *
     * 实测 2026-12-04：169 行的 mjdm 去重 57 个，**57/57 全部命中 wlmz.wlxh**，
     * 而 wlmz 每行都带 khdm（客户代码）与 wlmc（型材名称），
     * 于是 169 条外发记录 100% 可归集到客户（8 家，全部 khlb=01/03 的真实客户）。
     *
     * 两个坑：
     *   · wlmz 有 1 行 wlxh 带前导冒号（`:XD-01-0444`），与 `XD-01-0444` 重复 → 统一 ltrim 去冒号；
     *   · 重复时取**不带冒号**那行（正常编码），顺序固定，不随查询计划变。
     */
    const profR = await pool.query<{ wlxh: string; khdm: string; wlmc: string; colon: boolean }>(
      `select ltrim(doc->>'wlxh', ':') wlxh,
              coalesce(doc->>'khdm','') khdm,
              coalesce(doc->>'wlmc','') wlmc,
              (doc->>'wlxh' like ':%') colon
         from records_data where tenant_id=$1 and kind='legacy.full.wlmz'
        order by (doc->>'wlxh' like ':%')`, [tenantId]);
    const profileMap = new Map<string, { khdm: string; wlmc: string }>();
    for (const r of profR.rows) {
      const key = r.wlxh.trim();
      if (!key) continue;
      if (!profileMap.has(key)) profileMap.set(key, { khdm: r.khdm, wlmc: r.wlmc });
    }

    const openR = await storeOf().list<Record<string, unknown>>(KIND_MOLD_HANDOFF, { limit: 5000 })
      .catch(() => [] as Array<{ key: string; doc: unknown }>);

    const classify = (reason: string): 'customer' | 'quality' | 'other' => {
      if (/客户/.test(reason)) return 'customer';
      if (/(不良|断裂|磨损|维修|返修)/.test(reason)) return 'quality';
      return 'other';
    };

    const all = raw.rows.map((r, i) => {
      const d = r.doc;
      const reason = String(d.fxyy ?? '').trim();
      const sentAt = String(d.fsrq ?? '').slice(0, 10);
      const finishedAt = String(d.finishDate ?? '').slice(0, 10);
      const supplierCode = String(d.khdm ?? '');
      const mjdm = String(d.mjdm ?? '').trim();
      const prof = profileMap.get(mjdm);
      const customerCode = prof?.khdm ?? '';
      return {
        id: `legacy-${i}-${String(d.djhm ?? '')}-${String(d.mjbh ?? '')}`,
        docNo: String(d.djhm ?? ''),
        moldCode: String(d.mjbh ?? ''),
        moldModel: mjdm,
        profileName: prof?.wlmc ?? '',
        customerCode,
        customerName: customerCode ? nameMap.get(customerCode) ?? '' : '',
        supplierCode,
        supplierName: nameMap.get(supplierCode) ?? '',
        reason: reason || '(未填原因)',
        category: classify(reason),
        sentAt,
        finishedAt,
        isOpen: finishedAt === '',
        amount: round2(n(d.amount)),
        // P10/F33：费用缺值标记（n() 默认 0，需区分「真 0」与「没填」——老库空串/undefined 才算没填）
        hasAmount: d.amount !== undefined && d.amount !== null && String(d.amount).trim() !== '',
        receiver: String(d.jsr ?? ''),
        maker: String(d.zdr ?? ''),
        source: 'legacy.full.modelInOut',
        // 2026-12-05：页面（LiveList）读的是另一套字段名，原来五个列全是空
        //   模具名称←profileName、交出人←maker、接收人←receiver、交接时间←sentAt、方向←status(OUT/IN)
        // 这里按前端契约补齐别名，老字段保留（别处可能还在用）
        moldName: prof?.wlmc ?? '',
        fromUser: String(d.zdr ?? ''),
        toUser: String(d.jsr ?? ''),
        handoverAt: sentAt,
        status: finishedAt === '' ? 'OUT' : 'IN',
        directionRaw: String(d.mjsyfs ?? ''),
      };
    });

    const kw = keyword.toLowerCase();
    const matched = all.filter((x) => {
      if (moldCode && x.moldCode !== moldCode) return false;
      if (customerCode && x.customerCode !== customerCode) return false;
      if (kw) {
        const hay = `${x.moldCode} ${x.moldModel} ${x.profileName} ${x.customerName} ${x.supplierCode} ${x.supplierName} ${x.reason} ${x.docNo}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      if (view === 'customer') return x.category === 'customer';
      if (view === 'quality') return x.category === 'quality';
      if (view === 'open') return x.isOpen;
      return true;
    });

    const sum = {
      total: all.length,
      molds: new Set(all.map((x) => x.moldCode)).size,
      parties: new Set(all.map((x) => x.supplierCode)).size,
      amountTotal: round2(all.reduce((s2, x) => s2 + x.amount, 0)),
      customerCount: all.filter((x) => x.category === 'customer').length,
      customerAmount: round2(all.filter((x) => x.category === 'customer').reduce((s2, x) => s2 + x.amount, 0)),
      qualityCount: all.filter((x) => x.category === 'quality').length,
      qualityAmount: round2(all.filter((x) => x.category === 'quality').reduce((s2, x) => s2 + x.amount, 0)),
      openCount: all.filter((x) => x.isOpen).length,
      // P10/F33：费用缺值行数（页面口径说明用，原来誊写死 32）
      noAmount: all.filter((x) => !x.hasAmount).length,
      linkedCustomers: new Set(all.map((x) => x.customerCode).filter(Boolean)).size,
      attributed: all.filter((x) => x.customerCode !== '').length,
      unattributed: all.filter((x) => x.customerCode === '').length,
      dateRange: all.length
        ? `${all[all.length - 1].sentAt} ~ ${all[0].sentAt}`
        : '',
    };

    // 原因分布（前 20）
    const byReason = new Map<string, { reason: string; count: number; amount: number; category: string }>();
    for (const x of all) {
      const cur = byReason.get(x.reason) ?? { reason: x.reason, count: 0, amount: 0, category: x.category };
      cur.count += 1;
      cur.amount = round2(cur.amount + x.amount);
      byReason.set(x.reason, cur);
    }
    const reasonStats = [...byReason.values()].sort((a, b) => b.count - a.count).slice(0, 20);

    // 供应商分布
    const bySupplier = new Map<string, { code: string; name: string; count: number; amount: number }>();
    for (const x of all) {
      const cur = bySupplier.get(x.supplierCode) ?? {
        code: x.supplierCode, name: x.supplierName, count: 0, amount: 0,
      };
      cur.count += 1;
      cur.amount = round2(cur.amount + x.amount);
      bySupplier.set(x.supplierCode, cur);
    }

    // 按客户归集：谁的产品在改模，钱就该算到谁头上
    const byCustomer = new Map<string, {
      code: string; name: string; count: number; amount: number;
      customerCount: number; customerAmount: number; profiles: Set<string>;
    }>();
    for (const x of all) {
      const code = x.customerCode || '(未归集)';
      const cur = byCustomer.get(code) ?? {
        code,
        name: x.customerName || (x.customerCode ? '' : '型材号在型材表里找不到'),
        count: 0, amount: 0, customerCount: 0, customerAmount: 0, profiles: new Set<string>(),
      };
      cur.count += 1;
      cur.amount = round2(cur.amount + x.amount);
      if (x.category === 'customer') {
        cur.customerCount += 1;
        cur.customerAmount = round2(cur.customerAmount + x.amount);
      }
      if (x.moldModel) cur.profiles.add(x.moldModel);
      byCustomer.set(code, cur);
    }
    const customerStats = [...byCustomer.values()]
      .map((c) => ({ ...c, profiles: c.profiles.size }))
      .sort((a, b) => b.customerAmount - a.customerAmount || b.count - a.count);
    const customerOptions = customerStats
      .filter((c) => c.code !== '(未归集)')
      .map((c) => ({ code: c.code, name: c.name }));

    const start = (page - 1) * pageSize;
    return {
      items: matched.slice(start, start + pageSize),
      total: matched.length, page, pageSize,
      summary: sum,
      reasonStats,
      supplierStats: [...bySupplier.values()].sort((a, b) => b.count - a.count),
      customerStats,
      customerOptions,
      newHandoffs: openR.length,
      filters: { view, moldCode: moldCode || null, customerCode: customerCode || null, keyword: keyword || null },
      note: '现有数据 modelInOut 没有"交接人"字段，只有 khdm（外协单位，169/169 命中 pubkhxx 且全是 khlb=02）'
        + '和 jsr（接收人代码）。inorout 169 行全是 1、值域无字典，不用于判出入。'
        + '原因分类按文本归：含「客户」→ 客户设变；含 不良/断裂/磨损/维修/返修 → 质量返修；其余 → 其他变更。'
        + '客户归属按「模具代码 → 型材号 → 客户编码」逐级对应：模具代码去重 57 个全部能对到型材，169 条记录 100% 可归到客户。',
    };
  });

  // ── 2) 模具寿命：使用次数 / 寿命上限 ────────────────────────
  routes.set('GET mold/life', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const usage = await moldUsageMap(pool);
    const store = storeOf();
    // 寿命上限来自 mold.page.ts 的 life-policy（若配过）
    const policies = await store.list<Record<string, unknown>>('moldLifePolicy', { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const policyMap = new Map(policies.map((p) => [p.key, p.doc]));
    const kw = str(query?.keyword);
    let rows = [...usage.entries()].map(([moldCode, u]) => {
      const pol = policyMap.get(moldCode) as { maxUsageCount?: number } | undefined;
      const maxUsage = pol?.maxUsageCount ?? 0;
      const remain = maxUsage > 0 ? Math.max(0, maxUsage - u.uses) : null;
      return {
        id: moldCode,
        moldCode,
        moldName: u.material,
        usageCount: u.uses,
        maxUsageCount: maxUsage,
        remainingUses: remain,
        usageRate: maxUsage > 0 ? Math.round((u.uses / maxUsage) * 100) : null,
        totalShots: round2(u.shots),
        totalOutputTon: round2(u.tons),
        lastMaintainedAt: '',
        lastUsedAt: u.last,
        status: maxUsage > 0 ? (u.uses >= maxUsage ? 'EXHAUSTED' : 'ACTIVE') : 'NO_LIMIT_SET',
        statusRaw: u.stateRaw,
      };
    });
    if (kw) rows = rows.filter((r) => r.moldCode.includes(kw) || r.moldName.includes(kw));
    rows.sort((a, b) => b.usageCount - a.usageCount);
    const start = (page - 1) * pageSize;
    return {
      items: rows.slice(start, start + pageSize), total: rows.length, page, pageSize,
      statusMappingMissing: true,
      note: 'maxUsageCount 来自 moldLifePolicy（未配则为 0 且 status=NO_LIMIT_SET）；mjzt 值域无字典，原值在 statusRaw',
    };
  });

  // ── 3) 模具退役评估 ────────────────────────────────────────
  routes.set('GET mold-retirement', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const usage = await moldUsageMap(pool);
    const store = storeOf();
    const evals = await store.list<Record<string, unknown>>(KIND_MOLD_RETIRE, { limit: 5000 });
    const evalMap = new Map(evals.map((e) => [e.key, e.doc]));
    const kw = str(query?.keyword);
    const wantStatus = str(query?.status);
    let items = [...usage.entries()].map(([moldCode, u]) => {
      const ev = evalMap.get(moldCode) as { status?: string; score?: number; evaluatedAt?: string; retireReason?: string } | undefined;
      return {
        id: moldCode,
        moldCode,
        moldName: u.material,
        usageCount: u.uses,
        totalShots: round2(u.shots),
        status: ev ? String(ev.status ?? 'PENDING') : 'NOT_EVALUATED',
        retiredAt: ev?.status === 'RETIRED' ? String(ev.evaluatedAt ?? '') : null,
        retireReason: ev?.retireReason ?? '',
        lastEvaluatedAt: ev?.evaluatedAt ?? '',
        evaluationScore: ev?.score ?? null,
        reEvaluationRequired: ev ? Number(ev.score ?? 0) < 60 : true,
      };
    });
    if (kw) items = items.filter((x) => x.moldCode.includes(kw) || x.moldName.includes(kw));
    if (wantStatus && wantStatus !== 'ALL') items = items.filter((x) => x.status === wantStatus);
    items.sort((a, b) => b.usageCount - a.usageCount);
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize), total: items.length, page, pageSize,
      note: '现有数据没有退役流程表；score<60 建议复评（阈值 60 是业务口径，可按需调整）',
    };
  });

  routes.set('POST mold-retirement/evaluate', async (input) => {
    const b = bodyOf(input);
    const moldCode = need(str(b.moldCode) ?? str(b.moldId), 'moldCode');
    await assertMold(moldCode);
    const score = n(b.score, -1);
    if (score < 0 || score > 100) throw pageFail('INVALID_SCORE', 'score 必须在 0..100', 400);
    const store = storeOf();
    const status = score < 40 ? 'RETIRED' : score < 60 ? 'REVIEW' : 'ACTIVE';
    const doc = {
      moldCode, score,
      status,
      retireReason: str(b.comment) ?? '',
      evaluatedAt: new Date().toISOString(), evaluatedBy: currentTenantId(),
      version: '1',
    };
    await store.put(KIND_MOLD_RETIRE, moldCode, doc);
    return { moldId: moldCode, status, evaluatedAt: doc.evaluatedAt, score };
  });

  // ── 4) 试模记录（mjsyjl 里 rbdh 日报 + factMz）────────────
  routes.set('GET mold/trial/page', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const moldCode = str(query?.moldCode);
    // 实测：老库"试模"没有独立表；mjsyjl 里 factMz（实际模数）与 rbdh（日报号）是唯一可用痕迹。
    // 注意第 8 轮结论：源码判 modelFunction='试模' 永不触发（值域只有 生产/返工/试样），所以不按它筛。
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'mjsyjl',
      filters: [{ field: 'mjbh', value: moldCode }],
      allowedFields: ['mjbh', 'cldm', 'rbdh'] as const,
      keyword: { fields: ['mjbh', 'rbdh', 'cldm'], value: str(query?.keyword) },
      orderBy: { field: 'zdrq', dir: 'desc' },
      page, pageSize,
    });
    const items = r.items.map((x) => ({
      id: String(x._key ?? ''),
      moldCode: String(x.mjbh ?? ''),
      moldName: String(x.cldm ?? ''),
      trialNo: String(x.rbdh ?? ''),
      trialDate: String(x.zdrq ?? ''),
      operator: String(x.zdr ?? ''),
      machineNo: String(x.scsb ?? ''),
      shots: n(x.factMz),
      outputTon: round2(n(x.produceWeight)),
      result: 'UNKNOWN',
      statusRaw: String(x.mjzt ?? ''),
      remark: String(x.bz ?? ''),
    }));
    return {
      items, total: r.total, page, pageSize,
      note: '现有数据没有试模表：本页取 mjsyjl 的使用记录（rbdh 日报号 + factMz 模数）；result 无数据源，恒 UNKNOWN',
    };
  });

  // ── 5) 模具验收 / 改造（新实体，校验模具真实）───────────────
  routes.set('POST mold/accept', async (input) => {
    const b = bodyOf(input);
    const moldCode = need(str(b.moldCode), 'moldCode');
    await assertMold(moldCode);
    const store = storeOf();
    const key = `${moldCode}:${str(b.acceptanceNo) ?? Date.now()}`;
    const existing = await store.get<Record<string, unknown>>(KIND_MOLD_ACCEPT, key);
    if (existing) return { ...existing.doc, id: key, replayed: true };
    const doc = {
      acceptanceNo: key, moldCode,
      acceptedBy: str(b.acceptedBy) ?? currentTenantId(),
      acceptedAt: new Date().toISOString(),
      items: Array.isArray(b.items) ? b.items : [],
      result: str(b.result) ?? 'pass',
      remark: str(b.remark) ?? '',
      version: '1',
    };
    await store.insert(KIND_MOLD_ACCEPT, key, doc);
    return { ...doc, id: key, replayed: false };
  });

  routes.set('POST mold/adaptation', async (input) => {
    const b = bodyOf(input);
    const moldCode = need(str(b.moldCode), 'moldCode');
    await assertMold(moldCode);
    const reason = need(str(b.reason), 'reason');
    const store = storeOf();
    const key = `${moldCode}:${Date.now()}`;
    const doc = {
      adaptationNo: key, moldCode,
      reason,
      before: b.before ?? null,
      after: b.after ?? null,
      status: 'applied',
      appliedAt: new Date().toISOString(), appliedBy: currentTenantId(),
      version: '1',
    };
    await store.insert(KIND_MOLD_ADAPT, key, doc);
    return { ...doc, id: key };
  });

  // ── 6) 模具交接（列表 / 详情 / 接收）───────────────────────
  routes.set('GET mold/handoff/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const store = storeOf();
    const all = await store.list<Record<string, unknown>>(KIND_MOLD_HANDOFF, { limit: 5000 });
    const statusWant = str(query?.status);
    let items = all.map((r) => ({ id: r.key, ...r.doc }));
    if (statusWant && statusWant !== 'ALL') {
      items = items.filter((x) => String((x as { status?: string }).status ?? '') === statusWant);
    }
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize };
  });

  routes.set('GET mold/handoff/detail', async (input) => {
    const { query } = asPageInput(input);
    const id = need(str(query?.id) ?? str(query?.handoffId), 'id');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_MOLD_HANDOFF, id);
    if (!cur) throw pageFail('NOT_FOUND', `交接单 ${id} 不存在`, 404);
    return { id, ...cur.doc };
  });

  routes.set('POST mold/handoff/accept', async (input) => {
    const b = bodyOf(input);
    const id = need(str(b.id) ?? str(b.handoffId), 'id');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_MOLD_HANDOFF, id);
    if (!cur) {
      // 没单就先建一张（移动端扫码接管的真实场景：现场只有模具号）
      const moldCode = need(str(b.moldCode), 'moldCode');
      await assertMold(moldCode);
      const doc = {
        handoffId: id, moldCode,
        fromUser: str(b.fromUser) ?? '', toUser: str(b.toUser) ?? currentTenantId(),
        fromDept: '', toDept: '',
        handoverAt: new Date().toISOString(), status: 'ACCEPTED',
        remark: str(b.remark) ?? '', version: '1',
      };
      await store.insert(KIND_MOLD_HANDOFF, id, doc);
      return { id, ...doc };
    }
    if (String(cur.doc.status) === 'ACCEPTED') return { id, ...cur.doc, replayed: true };
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_MOLD_HANDOFF, id, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: 'ACCEPTED', acceptedAt: new Date().toISOString(),
      acceptedBy: str(b.acceptedBy) ?? currentTenantId(), version: next,
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, ...up };
  });

  // ── 7) 模具身份档案 ────────────────────────────────────────
  routes.set('GET mold/identity', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const moldCode = str(query?.moldCode);
    const usage = await moldUsageMap(pool);
    // 规格从 tempMjxx（1,692 行）取，它才有 mjgg（模具规格）与 position（存放位置）
    const specs = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.tempMjxx'`, [currentTenantId()]);
    const specMap = new Map(specs.rows.map((x) => [String(x.doc.mjbh ?? ''), x.doc]));
    const kw = str(query?.keyword);
    let items = [...usage.entries()].map(([moldCode2, u]) => {
      const sp = specMap.get(moldCode2);
      return {
        id: moldCode2,
        moldCode: moldCode2,
        moldName: u.material || String(sp?.wlmc ?? ''),
        spec: String(sp?.mjgg ?? ''),
        category: String(sp?.mjlbmc ?? ''),
        position: String(sp?.position ?? ''),
        device: String(sp?.forDevice ?? ''),
        firstUsedAt: u.first,
        lastUsedAt: u.last,
        usageCount: u.uses,
        statusRaw: u.stateRaw,
      };
    });
    if (moldCode) items = items.filter((x) => x.moldCode === moldCode);
    if (kw) items = items.filter((x) => x.moldCode.includes(kw) || x.moldName.includes(kw));
    items.sort((a, b) => b.usageCount - a.usageCount);
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize, statusMappingMissing: true };
  });

  // ── 8) 工装旅程（交接 + 保养 + 统计）───────────────────────
  routes.set('GET tooling', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const usage = await moldUsageMap(pool);
    const store = storeOf();
    const handovers = await store.list<Record<string, unknown>>(KIND_MOLD_HANDOFF, { limit: 5000 });
    const today = new Date().toISOString().slice(0, 10);
    const pending = handovers.filter((h) => String((h.doc as { status?: string }).status ?? '') === 'PENDING');
    const acceptedToday = handovers.filter((h) => String((h.doc as { acceptedAt?: string }).acceptedAt ?? '').startsWith(today));
    // 保养：mold.page.ts 的 repairs 记录（kind moldRepair）
    const repairs = await store.list<Record<string, unknown>>('moldRepair', { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const items = [...usage.entries()].map(([moldCode, u]) => ({
      id: moldCode,
      moldCode,
      moldName: u.material,
      usageCount: u.uses,
      lastUsedAt: u.last,
      statusRaw: u.stateRaw,
    })).sort((a, b) => b.usageCount - a.usageCount);
    const start = (page - 1) * pageSize;
    return {
      stats: {
        totalMolds: usage.size,
        pendingHandover: pending.length,
        overdueMaintenance: 0,
        acceptedToday: acceptedToday.length,
        repairRecords: repairs.length,
      },
      handovers: handovers.map((h) => ({ id: h.key, ...(h.doc as Record<string, unknown>) })),
      maintenances: repairs.map((r) => ({ id: r.key, ...(r.doc as Record<string, unknown>) })),
      molds: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      note: 'overdueMaintenance 恒 0：现有数据没有保养计划表（mold 模块只记返修），要算逾期需先建保养周期',
    };
  });

  /**
   * 模具处置记录（mjsyjl，6,805 行 / 6,212 付模具）
   *
   * 位置：模具管理的"为什么会停用/报废"这一段。`/more/tooling` 看的是模具清单
   * （编号/名称/使用次数/最后使用），`tooling/lifecycle` 看的是设计寿命；
   * 这页看的是**处置原因**——哪类问题把模具搞下来的。
   *
   * 数据画像（2026-12-04 实测）：
   *   · 6,805 条记录覆盖 6,212 付模具，绝大多数模具只有 1 条（最多的 9 条），
   *     所以它不是流水日志，而是"每付模具的处置登记"。
   *   · `bz`（备注）97.4% 有值：商务原因 1,886 / 裂桥 1,176 / 初始化 439 /
   *     拉毛 423 / 裂角 255 / 外径大 251 / 超厚 219 / 无模 180 / 改尺寸 92 / 超重 88。
   *   · `mjzt` 无码值字典，但与 bz 交叉后语义清晰：
   *     02 = 初始化（612 条里 439 是"初始化"）、03 = 技术处置（裂桥/拉毛/裂角…）、
   *     08 = 商务处置（1,841 条是"商务原因"）、14 = 启用报废模具。故按此标注并说明是推断。
   *   · `scbz`（生产班组）91% 为空、`produceWeight` 94% 为 0 —— 这两列如实标缺，不补假数。
   */
  routes.set('GET tooling/records', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    const reason = str(query?.reason)?.trim() ?? '';
    // all=全部 / tech=技术处置 / business=商务处置 / init=初始化 / other=其它
    const view = ['tech', 'business', 'init', 'other'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;
    const rsn = reason || null;

    // mjzt 码值 → 处置大类（推断依据：与 bz 的交叉分布，老库无字典）
    const TYPE_LABEL: Record<string, string> = {
      '01': '码值 01（未识别）',
      '02': '初始化',
      '03': '技术处置',
      '08': '商务处置',
      '13': '码值 13（未识别）',
      '14': '启用报废模具',
    };

    const base = `
      with r as (
        select btrim(coalesce(doc->>'mjbh','')) mold_code,
               left(coalesce(doc->>'zdrq',''),10) posted_on,
               coalesce(doc->>'bz','') reason,
               coalesce(doc->>'mjzt','') type_code,
               coalesce(nullif(doc->>'produceWeight','')::numeric,0) weight,
               coalesce(nullif(doc->>'factMz','')::numeric,0) fact_mz,
               coalesce(doc->>'cs1OutR','') param1,
               coalesce(doc->>'cs2InnerR','') param2,
               coalesce(doc->>'cs3Thickness','') param3,
               coalesce(doc->>'scbz','') crew,
               coalesce(doc->>'scsb','') device,
               coalesce(doc->>'zdr','') maker,
               coalesce(doc->>'rbdh','') report_no
          from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl'
      )`;

    const where = `where ($2::text is null or r.mold_code ilike $2::text or r.reason ilike $2::text)
        and ($3::text is null or r.reason = $3::text)
        and ( $4::text = 'all'
           or ($4::text = 'tech'     and r.type_code = '03')
           or ($4::text = 'business' and r.type_code = '08')
           or ($4::text = 'init'     and r.type_code = '02')
           or ($4::text = 'other'    and r.type_code not in ('02','03','08')) )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select * from r ${where}
        order by r.posted_on desc nulls last, r.mold_code limit $5 offset $6`,
      [tenantId, kw, rsn, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ n: string }>(
      `${base} select count(*)::text n from r ${where}`, [tenantId, kw, rsn, view]);

    // 原因分布：这是「哪类问题最多」的直接答案，独立于当前页
    const reasonR = await pool.query<{ reason: string; n: string; molds: string; first: string; last: string }>(
      `select coalesce(doc->>'bz','(未填)') reason,
              count(*)::text n,
              count(distinct coalesce(doc->>'mjbh',''))::text molds,
              min(left(coalesce(doc->>'zdrq',''),10)) first,
              max(left(coalesce(doc->>'zdrq',''),10)) last
         from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl'
        group by 1 order by count(*) desc limit 30`, [tenantId]);

    const sumR = await pool.query<{
      n: string; molds: string; with_reason: string; with_crew: string; with_weight: string;
      mn: string; mx: string; tech: string; business: string; init: string; other: string;
    }>(
      `select count(*)::text n,
              count(distinct coalesce(doc->>'mjbh',''))::text molds,
              count(*) filter (where coalesce(doc->>'bz','') <> '')::text with_reason,
              count(*) filter (where coalesce(doc->>'scbz','') <> '')::text with_crew,
              count(*) filter (where coalesce(nullif(doc->>'produceWeight','')::numeric,0) > 0)::text with_weight,
              min(left(coalesce(doc->>'zdrq',''),10)) mn,
              max(left(coalesce(doc->>'zdrq',''),10)) mx,
              count(*) filter (where doc->>'mjzt'='03')::text tech,
              count(*) filter (where doc->>'mjzt'='08')::text business,
              count(*) filter (where doc->>'mjzt'='02')::text init,
              count(*) filter (where coalesce(doc->>'mjzt','') not in ('02','03','08'))::text other
         from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl'`, [tenantId]);
    const sm = sumR.rows[0];

    const yearR = await pool.query<{ y: string; n: string }>(
      `select left(coalesce(doc->>'zdrq',''),4) y, count(*)::text n
         from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl'
          and coalesce(doc->>'zdrq','') <> '' group by 1 order by 1 desc`, [tenantId]);

    return {
      items: rows.rows.map((r) => ({
        id: `${r.mold_code}:${r.posted_on}:${r.reason}`,
        moldCode: r.mold_code,
        postedOn: r.posted_on,
        reason: r.reason || '(未填)',
        typeCode: r.type_code,
        typeLabel: TYPE_LABEL[r.type_code] ?? `码值 ${r.type_code}`,
        produceWeight: round2(Number(r.weight ?? 0)),
        factMz: round2(Number(r.fact_mz ?? 0)),
        // cs1/cs2/cs3 老库 95% 填的是字面 "0"，不过滤会在表里铺满 "0 / 0 / 0"
        params: [r.param1, r.param2, r.param3].filter((v) => v && v !== '0' && Number(v) > 0),
        crew: r.crew,
        device: r.device,
        reportNo: r.report_no,
      })),
      total: Number(totalR.rows[0]?.n ?? 0), page, pageSize,
      reasons: reasonR.rows.map((x) => ({
        reason: x.reason, count: Number(x.n), molds: Number(x.molds),
        firstSeen: x.first ?? '', lastSeen: x.last ?? '',
      })),
      yearStats: yearR.rows.filter((x) => /^\d{4}$/.test(x.y)).map((x) => ({ year: x.y, count: Number(x.n) })),
      summary: {
        records: Number(sm?.n ?? 0),
        molds: Number(sm?.molds ?? 0),
        withReason: Number(sm?.with_reason ?? 0),
        withCrew: Number(sm?.with_crew ?? 0),
        withWeight: Number(sm?.with_weight ?? 0),
        dateRange: sm?.mn ? `${sm.mn} ~ ${sm.mx}` : '',
        techRecords: Number(sm?.tech ?? 0),
        businessRecords: Number(sm?.business ?? 0),
        initRecords: Number(sm?.init ?? 0),
        otherRecords: Number(sm?.other ?? 0),
      },
      filters: { view, keyword: keyword || null, reason: reason || null },
      note: 'mjsyjl 是模具处置登记（每付模具约 1 条），不是使用流水。'
        + 'mjzt 码值现有数据没有字典，按与 bz 的交叉分布标注为 初始化/技术处置/商务处置/启用报废模具，'
        + '属推断而非字典结论。scbz（生产班组）91% 为空、produceWeight 94% 为 0，如实标缺。',
    };
  });

  // ── 9) 工装生命周期 ───────────────────────────────────────
  routes.set('GET tooling/lifecycle', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const usage = await moldUsageMap(pool);
    const store = storeOf();
    const policies = await store.list<Record<string, unknown>>('moldLifePolicy', { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const policyMap = new Map(policies.map((p) => [p.key, p.doc]));
    const repairs = await store.list<Record<string, unknown>>('moldRepair', { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const repairCount = new Map<string, number>();
    for (const r of repairs) {
      const code = String((r.doc as { moldId?: string; moldCode?: string }).moldId ?? (r.doc as { moldCode?: string }).moldCode ?? '');
      repairCount.set(code, (repairCount.get(code) ?? 0) + 1);
    }
    const kw = str(query?.keyword);
    const wantStatus = str(query?.status);
    let items = [...usage.entries()].map(([toolingCode, u]) => {
      const pol = policyMap.get(toolingCode) as { maxUsageCount?: number } | undefined;
      const designLife = pol?.maxUsageCount ?? 0;
      const remaining = designLife > 0 ? Math.max(0, designLife - u.uses) : null;
      return {
        id: toolingCode,
        toolingCode,
        toolingName: u.material,
        usedCount: u.uses,
        designLife,
        remainingLife: remaining,
        lifeRate: designLife > 0 ? Math.round((u.uses / designLife) * 100) : null,
        lastMaintainedAt: '',
        maintenanceCount: repairCount.get(toolingCode) ?? 0,
        controlledReuse: u.uses > 0 && (designLife === 0 || u.uses < designLife),
        lastUsedAt: u.last,
        status: remaining === null ? 'UNLIMITED' : remaining === 0 ? 'EXHAUSTED' : 'ACTIVE',
      };
    });
    if (kw) items = items.filter((x) => x.toolingCode.includes(kw) || x.toolingName.includes(kw));
    if (wantStatus && wantStatus !== 'ALL') items = items.filter((x) => x.status === wantStatus);
    items.sort((a, b) => b.usedCount - a.usedCount);
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize), total: items.length, page, pageSize,
      note: 'designLife 来自 moldLifePolicy；未配则 UNLIMITED（不假装有设计寿命）',
    };
  });

  // ── 10) 模具任务路由 ─────────────────────────────────────
  routes.set('GET tooling-task-route', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const usage = await moldUsageMap(pool);
    const store = storeOf();
    const tasks = await store.list<Record<string, unknown>>('toolingTask', { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const recent = [...usage.entries()].slice(0, pageSize).map(([moldCode, u]) => ({
      moldId: moldCode, moldCode, moldName: u.material,
      location: '', status: u.stateRaw,
    }));
    const start = (page - 1) * pageSize;
    return {
      molds: recent.slice(start, start + pageSize),
      tasks: tasks.map((t) => ({ id: t.key, ...(t.doc as Record<string, unknown>) })),
      total: usage.size, page, pageSize,
      note: '现有数据没有模具任务表；tasks 来自本系统记录 toolingTask，molds 来自 mjsyjl 使用记录',
    };
  });

  return routes;
}
