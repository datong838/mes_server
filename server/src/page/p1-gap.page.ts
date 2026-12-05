/**
 * p1-gap.page.ts —— P1 批次：源表齐、可立刻交付的 5 个接口（2026-12-05）
 *
 * 依据：`tasknet/接口缺口分批与验收-20261205.md` 的 P1（1 档）。
 * 这 5 个接口的前端页面「组件早就写好了，但路由没挂、后端路径 404」，
 * 所以补完接口还要把路由接上（4 条，见 routes/domains.tsx）。
 *
 * 数据源全部实测（tenant=1111，2026-12-05）：
 *   kjqj              84   会计期间 qj/ksrq/jsrq 全有
 *   clpdbnr        3,194   盘点明细 price/hssl/kjqj 全有（「仅 202407 / 202408 两期」）
 *   cljhcgdnr      9,209   采购明细 cgsl/cgxj/zdrq 全有；「cgzje 全空」 → 金额用 cgsl × cgxj
 *   docFileDetails    22   文档明细 fileCaption/fileVersion/fileState/publishPerson/fileDate 全有
 *   czrz          19,124   操作日志 xdatetime 全有（696 天）；「无失败标记」
 *   scheduleTotalInfo 2,901 排产汇总 Gydm/scheduleWeight/finishWeight/iDate 全有
 *   clckdnr        9,809   材料出库 cldm/sl/ckbmdm 全有（部门维度）
 *
 * 三条不能含糊的事实（都在 note 里回给前端）：
 *   ① 老库没有项目维度：cost/calculateDraft 前端要 projectCode，但 khddnr/khddml/clckdnr
 *      都没有项目字段。当前实现按「出库部门」归属（ckbmdm 100% 有值，部门领料是真实业务关系），
 *      项目维度要等业务提供「项目-领料」对应关系，不编。
 *   ② 老库操作日志没有失败标记：czrz 的 czlx 值域是 upe/增加/编辑/修改/删除/新增/add/更新，
 *      没有「失败」。所以 quick-stats 的 success = total、failed = 0，并在 note 里说明，
 *      不假装能区分成功失败。
 *   ③ 「排产汇总没有「冲突」概念」：scheduleTotalInfo 只有计划重量与完工重量。
 *      本接口按「计划 − 完工 > 0」派生为「负荷缺口」，reason 写缺口吨数，不编「冲突原因」。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { materialInfoMap } from './material-names.js';

export interface P1RouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const P1_GAP_PAGES: P1RouteDef[] = [
  { path: 'page/costHistory', method: 'GET', kind: 'query' },
  { path: 'page/qualityPolicyMaterials', method: 'GET', kind: 'query' },
  { path: 'page/qualityPolicyMaterials', method: 'POST', kind: 'command' },
  { path: 'page/quick-stats', method: 'GET', kind: 'query' },
  { path: 'page/scheduling-conflicts', method: 'GET', kind: 'query' },
  { path: 'page/scheduling-conflicts/{}/retry', method: 'POST', kind: 'command' },
  { path: 'cost/calculateDraft', method: 'GET', kind: 'query' },
  { path: 'cost/calculateDraft/confirm', method: 'POST', kind: 'command' },
];

/** 新录入的质量材料（老库 docFileDetails 只有 22 行，新录入走这个 kind） */
export const KIND_QUALITY_MATERIAL = 'qualityPolicyMaterial';
/** 费用归属草稿的确认记录（确认后落这一条，代表「这个草稿被认了」） */
export const KIND_COST_ALLOC_CONFIRM = 'costAllocationConfirm';
/** 排程缺口的重试记录（不真重排，只记「有人点过重试」） */
export const KIND_SCHEDULE_RETRY = 'schedulingConflictRetry';

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** 金额转「分」，前端 costHistory 用 amountCents 避免浮点误差 */
const toCents = (yuan: number): number => Math.round(yuan * 100);

export function createP1GapHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 历史期间成本 ─────────────────────────────────────────
  // 前端契约：{ period:{period,startDate,endDate}, summary:{totalCents,currency,itemCount},
  //             items:[{id,name,category,amountCents,currency}] }
  routes.set('GET page/costHistory', async (input) => {
    const { query } = asPageInput(input);
    const raw = str(query?.period);
    const tenantId = currentTenantId();

    // period 支持 '2024-08' 与 '202408' 两种写法；为空时取「最近一期有盘点数据」的期间
    let qj = '';
    if (raw) {
      // 先校验**原始串**的形状，再压缩成 6 位：直接清洗去非数字会把 '2024/08/x' 洗成 '202408'
      // 蒙混过关，最后报成「期间不存在」——那是错误码说了谎（格式错 ≠ 不存在）。
      const t = raw.trim();
      if (!/^\d{4}-?\d{2}$/.test(t)) {
        throw pageFail('INVALID_PERIOD', `期间格式应为 YYYY-MM，收到「${raw}」`, 400);
      }
      const compact = t.replace('-', '');
      const mm = Number(compact.slice(4, 6));
      if (mm < 1 || mm > 12) {
        throw pageFail('INVALID_PERIOD', `期间月份必须在 01-12，收到「${raw}」`, 400);
      }
      qj = compact;
    } else {
      const latest = await pool.query<{ qj: string }>(
        `select max(coalesce(doc->>'kjqj','')) qj from records_data
          where tenant_id=$1 and kind='legacy.full.clpdbnr'`, [tenantId]);
      qj = latest.rows[0]?.qj ?? '';
    }

    // 期间起止来自 kjqj（84 期全有）；没有这个期间就如实报错，不编日期
    const per = await pool.query<{ ksrq: string; jsrq: string }>(
      `select coalesce(doc->>'ksrq','') ksrq, coalesce(doc->>'jsrq','') jsrq
         from records_data where tenant_id=$1 and kind='legacy.full.kjqj' and coalesce(doc->>'qj','')=$2
        limit 1`, [tenantId, qj]);
    if (per.rowCount === 0) {
      throw pageFail('PERIOD_NOT_FOUND', `会计期间 ${qj || '(空)'} 不在 kjqj 表里`, 404);
    }
    const day = (v: string): string => (v ? v.slice(0, 10) : '');

    // 材料成本：盘点明细 price × hssl（实测 202407=12,055.14 / 202408=10,458.66）
    const inv = await pool.query<{ n: string; amt: string }>(
      `select count(*)::text n,
              coalesce(sum(nullif(doc->>'price','')::numeric * nullif(doc->>'hssl','')::numeric),0)::text amt
         from records_data where tenant_id=$1 and kind='legacy.full.clpdbnr'
          and coalesce(doc->>'kjqj','')=$2`, [tenantId, qj]);

    // 采购支出：cgsl × cgxj（cgzje 实测全空，不能用）；按制单日期 zdrq 的年月归属
    const month = `${qj.slice(0, 4)}-${qj.slice(4, 6)}`;
    const pur = await pool.query<{ n: string; amt: string }>(
      `select count(*)::text n,
              coalesce(sum(nullif(doc->>'cgsl','')::numeric * nullif(doc->>'cgxj','')::numeric),0)::text amt
         from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and left(coalesce(doc->>'zdrq',''),7)=$2`, [tenantId, month]);

    const invAmt = Number(inv.rows[0]?.amt ?? 0);
    const purAmt = Number(pur.rows[0]?.amt ?? 0);
    const invCnt = Number(inv.rows[0]?.n ?? 0);
    const purCnt = Number(pur.rows[0]?.n ?? 0);

    // 只列「真有行数」的成本项：某个期间没盘点就干脆不列这一项，
    // 而不是摆一条「材料盘点金额（0 行）0 元」—— 0 元的行会被误读成「盘点过了但是 0」
    const items: Array<{ id: string; name: string; category: string; amountCents: number; currency: string }> = [];
    if (invCnt > 0) {
      items.push({
        id: `inv-${qj}`,
        name: `材料盘点金额（${invCnt} 行）`,
        category: '材料成本',
        amountCents: toCents(invAmt),
        currency: 'CNY',
      });
    }
    // 采购明细全在 2026 年，2024 年的期间查不到就是 0 行 —— 不列一条「0 元」的噪音行
    if (purCnt > 0) {
      items.push({
        id: `pur-${qj}`,
        name: `采购支出（${purCnt} 行，参考口径）`,
        category: '采购',
        amountCents: toCents(purAmt),
        currency: 'CNY',
      });
    }

    return {
      period: { period: month, startDate: day(per.rows[0]?.ksrq ?? ''), endDate: day(per.rows[0]?.jsrq ?? '') },
      // 期间总成本「只算材料成本」，不含采购支出——两者口径不同，混加会得出一个没人认得的数
      summary: { totalCents: toCents(invAmt), currency: 'CNY', itemCount: items.length },
      items,
      note:
        '材料成本 = 盘点明细 price×hssl（clpdbnr 实测只有 202407/202408 两期有数据）；'
        + '采购支出 = 采购明细 cgsl×cgxj 按制单日期年月归属（cgzje 字段老库全空，不能用）；'
        + '汇总只合计材料成本，采购支出仅作参考、不计入期间总成本；'
        + '人工成本未计入——produceWorkers 只有工时没有单价，折算需要业务给工价。',
    };
  });

  // ── 2) 质量完整材料编制（列表 + 新建）────────────────────────
  // 老库 docFileDetails 22 行是真文档（fileCaption/fileVersion/fileState/publishPerson/fileDate 全有）
  routes.set('GET page/qualityPolicyMaterials', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword) ?? '';
    const status = str(query?.status) ?? 'all';
    const tenantId = currentTenantId();

    const legacy = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails'
        order by coalesce(doc->>'fileDate','') desc`, [tenantId]);
    const ours = await storeOf().list<Record<string, unknown>>(KIND_QUALITY_MATERIAL, { limit: 5000 });

    type Row = {
      id: string; code: string; title: string; category: string; status: string;
      version: string; owner: string; updatedAt: string; remark?: string;
    };
    const rows: Row[] = [];
    for (const r of legacy.rows) {
      const d = r.doc as Record<string, unknown>;
      rows.push({
        // 实测：fileFlowId / fileKeyword 全空，真正有值的是 fileSaveName（文件名）与 fileCx（分类码）
        id: `legacy-${String(d.fileSaveName ?? '')}`.slice(0, 64),
        code: String(d.fileSaveName ?? ''),
        title: String(d.fileCaption ?? ''),
        category: String(d.fileCx ?? '') === '' ? '' : `分类码 ${String(d.fileCx)}`,
        // 老库 fileState 是原码（实测存在），归一成前端枚举：非空即视为已归档
        status: String(d.fileState ?? '') === '' ? 'draft' : 'approved',
        version: String(d.fileVersion ?? ''),
        owner: String(d.publishPerson ?? ''),
        updatedAt: String(d.fileDate ?? ''),
      });
    }
    for (const r of ours) {
      const d = r.doc as Record<string, unknown>;
      rows.push({
        id: r.key,
        code: String(d.code ?? ''),
        title: String(d.title ?? ''),
        category: String(d.category ?? ''),
        status: String(d.status ?? 'draft'),
        version: String(d.version ?? 'v1'),
        owner: String(d.owner ?? ''),
        updatedAt: String(d.updatedAt ?? ''),
        ...(d.remark ? { remark: String(d.remark) } : {}),
      });
    }

    const filtered = rows.filter((r) => {
      if (status !== 'all' && r.status !== status) return false;
      if (keyword) {
        const hay = `${r.code} ${r.title} ${r.category} ${r.owner}`.toLowerCase();
        if (!hay.includes(keyword.toLowerCase())) return false;
      }
      return true;
    });
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      note:
        `老库 docFileDetails 22 行为真实文档（标题/版本/状态/发布人/日期全有），`
        + `另 ${ours.length} 行为本系统新录入；状态按「fileState 非空即已归档」归一，`
        + '老库没有「审核中/驳回」这类中间态。',
    };
  });

  routes.set('POST page/qualityPolicyMaterials', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const code = str(body.code) ?? '';
    const title = str(body.title) ?? '';
    const category = str(body.category) ?? '';
    const owner = str(body.owner) ?? '';
    if (!code) throw pageFail('MISSING_FIELD', '缺少 code', 400);
    if (!title) throw pageFail('MISSING_FIELD', '缺少 title', 400);
    const store = storeOf();
    const exists = await store.get(KIND_QUALITY_MATERIAL, code).catch(() => null);
    if (exists) throw pageFail('RECORD_ALREADY_EXISTS', `材料编码 ${code} 已存在`, 409);
    const now = new Date().toISOString();
    const doc = {
      code, title, category, owner,
      status: 'draft',
      version: 'v1',
      updatedAt: now,
      ...(str(body.remark) ? { remark: String(body.remark) } : {}),
    };
    await store.insert(KIND_QUALITY_MATERIAL, code, doc);
    return { id: code, ...doc };
  });

  // ── 3) 统计小助手 ───────────────────────────────────────────
  // 前端契约：{ total, success, failed, successRate, buckets:[{bucket,total,success,failed}] }
  // 数据源：czrz 操作日志（19,124 行 / 696 天）。「老库没有失败标记」，所以 failed 恒 0。
  routes.set('GET page/quick-stats', async (input) => {
    const { query } = asPageInput(input);
    const from = str(query?.from) ?? '';
    const to = str(query?.to) ?? '';
    const granularity = (str(query?.granularity) ?? 'day') === 'hour' ? 'hour' : 'day';
    const tenantId = currentTenantId();
    const dayRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!dayRe.test(from) || !dayRe.test(to)) {
      throw pageFail('INVALID_RANGE', 'from / to 必须是 YYYY-MM-DD', 400);
    }
    if (from > to) throw pageFail('INVALID_RANGE', `from(${from}) 晚于 to(${to})`, 400);

    // xdatetime 是不补零的文本（2026-11-26 9:57:11），先正则校验再 to_timestamp，
    // 脏格式行不参与统计但也不让整页失败（与 operationLog 同一处理）
    const unit = granularity === 'hour' ? 'hour' : 'day';
    const r = await pool.query<{ bucket: string; n: string }>(
      `select to_char(date_trunc('${unit}', ts), 'YYYY-MM-DD${granularity === 'hour' ? ' HH24:00' : ''}') bucket,
              count(*)::text n
         from (
           select case
                    when doc->>'xdatetime' ~ '^\\d{4}-\\d{2}-\\d{2} \\d{1,2}:\\d{2}:\\d{2}$'
                    then to_timestamp(doc->>'xdatetime', 'YYYY-MM-DD HH24:MI:SS')
                  end ts
             from records_data where tenant_id=$1 and kind='legacy.full.czrz'
         ) t
        where ts is not null and ts::date between $2::date and $3::date
        group by 1 order by 1`, [tenantId, from, to]);

    const buckets = r.rows.map((x) => {
      const n = Number(x.n);
      return { bucket: x.bucket, total: n, success: n, failed: 0 };
    });
    const total = buckets.reduce((a, b) => a + b.total, 0);
    return {
      total,
      // 老库没有失败标记：把「有记录」当成功，failed 恒 0 —— note 里写明，避免被当成「零故障」
      success: total,
      failed: 0,
      successRate: total > 0 ? 1 : 0,
      buckets,
      note:
        '统计口径 = 老库操作日志 czrz 的条数（按 xdatetime 分桶）。'
        + '「czrz 没有失败标记」（czlx 只有 upe/增加/编辑/修改/删除/新增/add/更新），'
        + '所以 success 恒等于 total、failed 恒 0 —— 这不是「零故障」，是「老库不记失败」。',
    };
  });

  // ── 4) 排程受阻 ─────────────────────────────────────────────
  // 前端契约：{ items:[{conflictId,orderNo,resourceCode,resourceName,reason,status,occurredAt,retryCount}], total }
  // 派生口径：scheduleTotalInfo 按工序 Gydm 汇总「计划重量 − 完工重量 > 0」即负荷缺口
  routes.set('GET page/scheduling-conflicts', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword) ?? '';
    const wantStatus = str(query?.status) ?? 'ALL';
    const tenantId = currentTenantId();

    // 先看「计划重量」到底有没有值：实测 scheduleWeight 2,901 行全为 0，
    // khddcpzpgxb 的 jhcgzl / nowPmWeight 也是全 0 —— 没有计划基线就算不出缺口。
    // 这种情况必须返回空并说明，不能拿「完工重量」自己跟自己比。
    const base = await pool.query<{ plan: string; done: string }>(
      `select coalesce(sum(nullif(doc->>'scheduleWeight','')::numeric),0)::text plan,
              coalesce(sum(nullif(doc->>'finishWeight','')::numeric),0)::text done
         from records_data where tenant_id=$1 and kind='legacy.full.scheduleTotalInfo'`, [tenantId]);
    const planTotal = Number(base.rows[0]?.plan ?? 0);
    if (!(planTotal > 0)) {
      const doneTotal = Number(base.rows[0]?.done ?? 0);
      return {
        items: [],
        total: 0,
        note:
          '老库没有计划重量字段：排产汇总 scheduleTotalInfo 的 scheduleWeight 2,901 行全为 0，'
          + `排产明细 khddcpzpgxb 的 jhcgzl / nowPmWeight 也是全 0；只有完工重量有值（合计 ${doneTotal.toFixed(2)}）。`
          + '没有计划基线就算不出「负荷缺口」，所以本页返回空 —— 这不是查询失败，是数据源缺一列。'
          + '要启用本页，需要业务补「工序计划重量」的来源（或改用「交期已到但未完工」的另一种判定，需业务定）。',
      };
    }

    const r = await pool.query<{ gydm: string; plan: string; done: string; last: string }>(
      `select coalesce(doc->>'Gydm','') gydm,
              coalesce(sum(nullif(doc->>'scheduleWeight','')::numeric),0)::text plan,
              coalesce(sum(nullif(doc->>'finishWeight','')::numeric),0)::text done,
              max(coalesce(doc->>'iDate','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.scheduleTotalInfo'
        group by 1`, [tenantId]);

    const gy = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'gydm','') code, coalesce(doc->>'gymc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`, [tenantId]);
    const gyMap = new Map(gy.rows.map((x) => [x.code, x.name]));

    const retries = await storeOf().list<Record<string, unknown>>(KIND_SCHEDULE_RETRY, { limit: 5000 });
    const retryMap = new Map<string, number>();
    for (const rv of retries) {
      const d = rv.doc as { conflictId?: string; count?: number };
      const id = String(d.conflictId ?? '');
      if (id) retryMap.set(id, Number(d.count ?? 1));
    }

    type Item = {
      conflictId: string; orderNo: string; resourceCode: string; resourceName: string;
      reason: string; status: string; occurredAt: string; retryCount: number;
    };
    const items: Item[] = [];
    for (const x of r.rows) {
      const plan = Number(x.plan);
      const done = Number(x.done);
      const gap = round2(plan - done);
      if (!(gap > 0)) continue; // 完工 ≥ 计划的工序不是「受阻」
      const id = `SC-${x.gydm || 'NA'}`;
      const retryCount = retryMap.get(id) ?? 0;
      items.push({
        conflictId: id,
        // 老库排产汇总是「工序级」，没有订单维度 —— 空着比编一个订单号好
        orderNo: '',
        resourceCode: x.gydm,
        resourceName: gyMap.get(x.gydm) ?? x.gydm,
        reason: `计划 ${plan.toFixed(2)} / 完工 ${done.toFixed(2)}，缺口 ${gap.toFixed(2)}`,
        status: retryCount > 0 ? 'RETRYING' : 'BLOCKED',
        occurredAt: String(x.last).slice(0, 10),
        retryCount,
      });
    }
    items.sort((a, b) => b.retryCount - a.retryCount || a.resourceCode.localeCompare(b.resourceCode));

    const filtered = items.filter((it) => {
      if (wantStatus !== 'ALL' && it.status !== wantStatus) return false;
      if (keyword) {
        const hay = `${it.resourceCode} ${it.resourceName} ${it.reason}`.toLowerCase();
        if (!hay.includes(keyword.toLowerCase())) return false;
      }
      return true;
    });
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      note:
        '派生口径：老库排产汇总（scheduleTotalInfo，2,901 行）按工序汇总「计划重量 − 完工重量 > 0」为负荷缺口。'
        + '「老库没有「冲突」概念，也没有订单维度与冲突原因」 —— orderNo 为空、reason 写的是缺口吨数，不编原因。'
        + '工序名按 pubgyxx.gymc 翻译，查不到就原样显示工序代码。',
    };
  });

  routes.set('POST page/scheduling-conflicts/{}/retry', async (input) => {
    const params = (input as { params?: Record<string, string> }).params ?? {};
    const conflictId = str(params['1']) ?? str(params.id) ?? '';
    if (!conflictId) throw pageFail('MISSING_FIELD', '缺少 conflictId', 400);
    const store = storeOf();
    const prev = await store.get(KIND_SCHEDULE_RETRY, conflictId).catch(() => null);
    const count = Number((prev?.doc as { count?: number } | undefined)?.count ?? 0) + 1;
    // 不真触发重排（老库没有排程引擎），只记「谁点过重试」——重试次数用于页面排序与跟踪
    await store.put(KIND_SCHEDULE_RETRY, conflictId, {
      conflictId, count, lastRetryAt: new Date().toISOString(),
    });
    return { conflictId, status: 'RETRYING', retryCount: count };
  });

  // ── 5) 材料费用归属草稿 ─────────────────────────────────────
  // 前端要 projectCode；「老库没有项目维度」（khddnr/khddml/clckdnr 都没有项目字段），
  // 这里把 projectCode 解释为「出库部门代码」（clckdnr.ckbmdm 100% 有值），按部门领用归属。
  routes.set('GET cost/calculateDraft', async (input) => {
    const { query } = asPageInput(input);
    const projectCode = (str(query?.projectCode) ?? '').trim();
    if (!projectCode) throw pageFail('INVALID_PROJECT_CODE', '缺少 projectCode', 400);
    const tenantId = currentTenantId();

    const dept = await pool.query<{ name: string }>(
      `select coalesce(doc->>'bmmc','') name from records_data
        where tenant_id=$1 and kind='legacy.full.pubbmxx' and coalesce(doc->>'bmdm','')=$2 limit 1`,
      [tenantId, projectCode]);

    // 该部门的材料领用（clckdnr）：量大者在前，按「最近一次有效采购价」折算金额（与消耗金额同口径）
    const r = await pool.query<{ cldm: string; qty: string }>(
      `select coalesce(doc->>'cldm','') cldm,
              coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.clckdnr'
          and coalesce(doc->>'ckbmdm','')=$2
        group by 1 having coalesce(sum(nullif(doc->>'sl','')::numeric),0) > 0
        order by 2 desc limit 50`, [tenantId, projectCode]);

    const priceR = await pool.query<{ cldm: string; price: string }>(
      `select cldm, price from (
         select coalesce(doc->>'cldm','') cldm,
                coalesce(nullif(doc->>'cgxj','')::numeric, 0) price,
                row_number() over (partition by coalesce(doc->>'cldm','')
                  order by coalesce(nullif(doc->>'zdrq',''), nullif(doc->>'lastMakeDate',''), '') desc) rn
           from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
            and coalesce(nullif(doc->>'cgxj','')::numeric, 0) > 0
       ) t where rn = 1`, [tenantId]);
    const priceMap = new Map(priceR.rows.map((x) => [x.cldm, Number(x.price)]));
    const infoMap = await materialInfoMap(pool);

    const lines = r.rows.map((x, i) => {
      const qty = round2(Number(x.qty));
      const price = priceMap.get(x.cldm);
      const info = infoMap.get(x.cldm);
      return {
        id: `${projectCode}-${i + 1}`,
        materialCode: x.cldm,
        materialName: info?.name ?? '',
        quantity: qty,
        // 没有采购价：单价与金额都给 0 并靠 note 说明，「不用估算价冒充」
        unitPrice: price ?? 0,
        amount: price === undefined ? 0 : round2(qty * price),
        allocationTarget: dept.rows[0]?.name || projectCode,
        allocationRatio: 1,
      };
    });
    const total = round2(lines.reduce((a, l) => a + l.amount, 0));
    return {
      draftId: `DRAFT-${projectCode}`,
      projectCode,
      projectName: dept.rows[0]?.name ?? '',
      currency: 'CNY',
      totalAmount: total,
      status: 'DRAFT',
      lines,
      updatedAt: new Date().toISOString(),
      note:
        '老库没有项目维度（订单主表/明细/出库明细都没有项目字段），'
        + '本草稿把 projectCode 解释为「出库部门代码」，按部门材料领用归属（clckdnr.ckbmdm 100% 有值）。'
        + '若要按真实项目归属，需要业务提供「项目-领料」对应关系。'
        + '金额 = 领用量 × 该物料最近一次有效采购价（与物料消耗金额同口径）；'
        + '没有采购价的物料 amount=0 且不算进总额。',
    };
  });

  routes.set('POST cost/calculateDraft/confirm', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const projectCode = (str(body.projectCode) ?? '').trim();
    const draftId = (str(body.draftId) ?? '').trim();
    if (!projectCode || !draftId) throw pageFail('MISSING_FIELD', '缺少 projectCode / draftId', 400);
    const store = storeOf();
    const key = `${projectCode}:${draftId}`;
    const exists = await store.get(KIND_COST_ALLOC_CONFIRM, key).catch(() => null);
    if (exists) {
      // 幂等：同一个草稿重复确认不再落一条
      return { confirmed: true, draftId, idempotent: true };
    }
    await store.insert(KIND_COST_ALLOC_CONFIRM, key, {
      projectCode, draftId, confirmedAt: new Date().toISOString(),
    });
    return { confirmed: true, draftId, idempotent: false };
  });

  return routes;
}
