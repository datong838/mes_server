/**
 * schedule-pool.page.ts —— 未来排期「排的订单」浮层（2026-12-15 正向口径）
 *
 * 调研依据：tasknet/补充检查-链路顺序与排程台-20261215/调研-排期池正向口径与老库完工回写链路-20261215.md
 * 口径：排期从客户订单确认（khddml.zt=05）正向来，不看报工侧。
 *   A 在制未完（排产项目 ypcsl−ywgsl>0，键 (cpdm,hssl)=(cpdm,ypcsl)）
 *   B 未进车间（无项目匹配，余量=订货−实发 × 换算支数比，按路线展开）← 原 C 改码
 *   已产未发（原 B，匹配到已完成项目）2026-12-15 21:39 用户定：过滤掉不要了
 *   窗口：交期 ∈ [base−60天, 未来]；排除 1900 脏交期、作废单（zt=02）
 * 客户：khddml.khdm → pubkhxx.khqc/khjc（订单头级，每单一个客户）
 *
 * 端点：
 *   GET  page/schedule-pool            分页订单列表（按客户分组聚合 + 行级明细）
 *   POST page/schedule-pool/repick     按勾选订单集合重算 7 天排期（复用 run-daily-schedule 同口径）
 */
import type { Pool } from 'pg';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

const execFileP = promisify(execFile);

export interface SchedulePoolRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const SCHEDULE_POOL_PAGES: SchedulePoolRouteDef[] = [
  { path: 'page/schedule-pool', method: 'GET', kind: 'query' },
  { path: 'page/schedule-pool/repick', method: 'POST', kind: 'command' },
];

interface PoolLine {
  wf: string; cp: string; cx: string; dh: string; sj: string; hs: string; due: string;
  khdm: string; khqc: string; khjc: string;
}

export function createSchedulePoolHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  const addDays = (iso: string, n: number): string => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };

  const queryPool = async (tenantId: string): Promise<{ lines: PoolLine[]; baseDate: string }> => {
    const b = await pool.query<{ d: string | null }>(
      `select max(starts_at::date)::text d from labor_entry where tenant_id = $1::uuid`,
      [tenantId],
    );
    const baseDate = b.rows[0]?.d || '';
    if (!baseDate) throw pageFail('NO_BASE_DATE', '没有 labor_entry 基准日', 500);
    const r = await pool.query<PoolLine>(
      `with ml as (
         select btrim(doc->>'wfddbh') wf, doc->>'khdm' khdm, doc->>'zt' zt
           from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddml'
       ), k as (
         select doc->>'khdm' khdm, max(doc->>'khqc') khqc, max(doc->>'khjc') khjc
           from records_data where tenant_id = $1::uuid and kind = 'legacy.full.pubkhxx' group by 1
       )
       select nr.wf, nr.cp, nr.cx, nr.dh, nr.sj, nr.hs, nr.due, ml.khdm, k.khqc, k.khjc
         from (
           select btrim(doc->>'wfddbh') wf, btrim(doc->>'cpdm') cp, btrim(doc->>'cx') cx,
                  coalesce(nullif(doc->>'dhsl','')::numeric,0) dh,
                  coalesce(nullif(doc->>'sjfhsl','')::numeric,0) sj,
                  coalesce(nullif(doc->>'hssl','')::numeric,0) hs,
                  left(doc->>'jhsj',10) due
             from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddnr'
         ) nr
         join ml on ml.wf = nr.wf and ml.zt = '05'
         join k on k.khdm = ml.khdm
        where nr.due >= $2::text and nr.due <= '2999-12-31'
          and nr.dh > 0 and nr.dh > nr.sj
        order by nr.due asc, nr.wf asc, nr.cx asc`,
      [tenantId, addDays(baseDate, -60)],
    );
    return { lines: r.rows, baseDate };
  };

  const segmentOf = async (tenantId: string): Promise<{ openKeys: Set<string>; doneKeys: Set<string> }> => {
    const openR = await pool.query<{ k: string }>(
      `select distinct btrim(doc->>'cpdm') || '|' || coalesce(nullif(doc->>'ypcsl','')::numeric,0)::text k
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.khddPmDetails'
          and coalesce(nullif(doc->>'ypcsl','')::numeric,0) > 0
          and coalesce(nullif(doc->>'ywgsl','')::numeric,0) < coalesce(nullif(doc->>'ypcsl','')::numeric,0)`,
      [tenantId],
    );
    const doneR = await pool.query<{ k: string }>(
      `select distinct btrim(doc->>'cpdm') || '|' || coalesce(nullif(doc->>'ypcsl','')::numeric,0)::text k
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.khddPmDetails'
          and coalesce(nullif(doc->>'ypcsl','')::numeric,0) > 0
          and coalesce(nullif(doc->>'ywgsl','')::numeric,0) >= coalesce(nullif(doc->>'ypcsl','')::numeric,0)`,
      [tenantId],
    );
    return { openKeys: new Set(openR.rows.map((x) => x.k)), doneKeys: new Set(doneR.rows.map((x) => x.k)) };
  };

  // ── 1) 订单池列表（浮层数据）────────────────────────────
  routes.set('GET page/schedule-pool', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(5000, Math.max(10, num(query?.pageSize, 50)));
    const kw = (str(query?.keyword) ?? '').trim();
    const segFilter = (str(query?.segment) ?? '').trim(); // ''=all / A / B / C

    const { lines, baseDate } = await queryPool(tenantId);
    const today = baseDate; // 与排程脚本基准日一致（labor_entry 最近有报工日）
    const { openKeys, doneKeys } = await segmentOf(tenantId);

    // 行级判定三段
    interface Item {
      orderId: string; orderNo: string; lineNo: string; product: string;
      dueDate: string; overdueDays: number; segment: 'A' | 'B' | 'C';
      orderedQty: number; shippedQty: number; remainQty: number; remainPieces: number;
      khdm: string; customerName: string; customerShort: string;
    }
    const mapped: Item[] = lines.map((l) => {
      const dh = Number(l.dh), sj = Number(l.sj), hs = Number(l.hs);
      const key = `${l.cp}|${hs}`;
      const seg: 'A' | 'B' | 'C' = openKeys.has(key) ? 'A' : doneKeys.has(key) ? 'B' : 'C';
      const ratio = dh > 0 && hs > 0 ? hs / dh : 0;
      return {
        orderId: `${l.wf}#${l.cx}`, orderNo: l.wf, lineNo: l.cx, product: l.cp,
        dueDate: l.due,
        overdueDays: l.due && l.due < today ? Math.floor((new Date(`${today}T00:00:00`).getTime() - new Date(`${l.due}T00:00:00`).getTime()) / 86400000) : 0,
        segment: seg,
        orderedQty: dh, shippedQty: sj, remainQty: dh - sj,
        remainPieces: Math.round((dh - sj) * ratio),
        khdm: l.khdm, customerName: l.khqc || l.khdm, customerShort: l.khjc || l.khdm,
      };
    });
    // 2026-12-15 21:39 用户定：已产未发（原 B，doneKeys 命中）过滤掉不要了；
    // 原 C（未进车间）段码改为 B → 池内仅 A=在制未完、B=未进车间
    const items: Item[] = mapped
      .filter((x) => x.segment !== 'B')
      .map((x) => (x.segment === 'C' ? { ...x, segment: 'B' as const } : x));
    const filtered = items.filter((x) =>
      (segFilter ? x.segment === segFilter : true) &&
      (kw ? `${x.orderNo}${x.product}${x.customerName}`.toLowerCase().includes(kw.toLowerCase()) : true),
    );
    // EDD 序：交期升序 → 单号
    filtered.sort((a, b) => a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.orderNo.localeCompare(b.orderNo));
    const start = (page - 1) * pageSize;

    // 按客户分组汇总（全量口径，不受分页影响）
    const byCustomer = new Map<string, { khdm: string; name: string; orders: Set<string>; remainQty: number; remainPieces: number; segments: { a: number; b: number; c: number } }>();
    for (const x of items) {
      const cur = byCustomer.get(x.khdm) || { khdm: x.khdm, name: x.customerName, orders: new Set<string>(), remainQty: 0, remainPieces: 0, segments: { a: 0, b: 0, c: 0 } };
      cur.orders.add(x.orderNo); cur.remainQty += x.remainQty; cur.remainPieces += x.remainPieces;
      cur.segments[x.segment === 'A' ? 'a' : x.segment === 'B' ? 'b' : 'c']++;
      byCustomer.set(x.khdm, cur);
    }
    const customers = [...byCustomer.entries()]
      .map(([khdm, v]) => ({ khdm, name: v.name, orders: v.orders.size, remainQty: Math.round(v.remainQty), remainPieces: v.remainPieces, segments: v.segments }))
      .sort((a, b) => b.remainQty - a.remainQty);

    const cnt = { a: items.filter((x) => x.segment === 'A').length, b: items.filter((x) => x.segment === 'B').length, c: items.filter((x) => x.segment === 'C').length };
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page, pageSize,
      summary: {
        lines: items.length,
        orders: new Set(items.map((x) => x.orderNo)).size,
        customers: byCustomer.size,
        remainQty: Math.round(items.reduce((s, x) => s + x.remainQty, 0)),
        remainPieces: items.reduce((s, x) => s + x.remainPieces, 0),
        segments: cnt,
        window: { from: addDays(baseDate, -60), base: today },
      },
      customers,
      note: '待排期订单 = 已确认客户订单（含刚过交期的逾期单），正向来自订单确认，不看报工。'
        + 'A=车间在制未完（继续排）；B=未进车间（按路线展开）；已产未发已过滤，不再进入待排池。'
        + '数量为订货−实发余量（kg/件），支数为按订单换算比折算。',
    };
  });

  // ── 2) 按勾选重算（调排程脚本同口径）─────────────────────
  routes.set('POST page/schedule-pool/repick', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(b.orderIds) ? b.orderIds.filter((x): x is string => typeof x === 'string') : [];
    if (!ids.length) throw pageFail('INVALID_ARGUMENT', 'orderIds 不能为空');
    // orderIds 形如 "2026110829#1"（单号#行号）；只传单号（不带#）表示该单全部行
    const lineKeys = new Set(ids.filter((x) => x.includes('#')).map((x) => x.trim()));
    const wfOnly = new Set(ids.filter((x) => !x.includes('#')).map((x) => x.trim()));
    const tenantId = currentTenantId();
    // 校验勾选单在正向池内（防伪造/作废单）
    const { lines } = await queryPool(tenantId);
    const valid = new Set(lines.map((l) => `${l.wf}#${l.cx}`));
    const picked = lines.filter((l) => lineKeys.has(`${l.wf}#${l.cx}`) || wfOnly.has(l.wf));
    const invalid = ids.filter((x) => !valid.has(x.trim()) && !wfOnly.has(x.trim()));
    if (!picked.length) throw pageFail('NOT_FOUND', '勾选的订单都不在待排池里', 404);

    // 暂存勾选集合到 records_data（schedulePoolPick），排程脚本 --pick= 选择文件读取
    const pickDoc = {
      pickedAt: new Date().toISOString(),
      orderIds: [...new Set(picked.map((l) => `${l.wf}#${l.cx}`))],
      note: '前端浮层勾选重排',
    };
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1::uuid, 'schedulePoolPick', 'latest', $2::jsonb, 1, now(), now())
       on conflict (tenant_id, kind, key)
       do update set doc = excluded.doc, version = records_data.version + 1, updated_at = now()`,
      [tenantId, JSON.stringify(pickDoc)],
    );
    // 触发重算（同步等待；排程脚本约 20–40s）
    const { stdout } = await execFileP(
      './node_modules/.bin/tsx',
      ['scripts/run-daily-schedule.ts', '--pick=latest'],
      { cwd: process.cwd(), timeout: 180_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, TENANT_ID: tenantId } },
    ).catch((e: Error & { stdout?: string }) => {
      if (e.stdout) return { stdout: String(e.stdout) };
      throw pageFail('SCHEDULE_RUN_FAILED', `重算失败：${e.message}`, 500);
    });
    let poolSummary: Record<string, unknown> = {};
    try {
      const m = stdout.match(/\{[\s\S]*\}/);
      if (m) {
        const doc = JSON.parse(m[0]);
        poolSummary = doc.pool ?? {};
      }
    } catch { /* 忽略解析失败，脚本报错信息已在 stdout/stderr */ }
    return {
      ok: true,
      picked: pickDoc.orderIds.length,
      pool: poolSummary,
      note: '已按勾选订单重算 7 天排期（与原排期同一套规则，只调整了订单范围）；结果写入排班计划。',
    };
  });

  return routes;
}
