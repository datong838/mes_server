/**
 * page/ai-review.page.ts —— F28 ③：POST /api/tnet/ai/review（AI 辅助核对的真执行端点）。
 *
 * 链路：ContextAssembler（真库组织上下文）→ callLlm（DeepSeek，可插拔）→ ai_usage 计费。
 * 幂等：ai_usage(tenant,event_id) 唯一——同一 event_id 重放返回上次结果（库内查回执）。
 * 配额：ai_quota.limit_tokens vs ai_usage_totals 视图累计；超限 429 AI_QUOTA_EXCEEDED。
 * 插拔：无 cloud/ai/.env 或 MES_AI_ENABLED=false → 503 AI_MODULE_DISABLED（前端静默）。
 * 采纳动线第一级：POST /api/tnet/ai/decision 写 ai_review_decision 留痕（不碰业务表）。
 */
import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import type { HandlerFn } from '../http/server.js';
import { currentTenantId } from '../http/request-context.js';
import { pageFail, str } from './page-support.js';
import { loadAiConfig, callLlm, redactConfig, type AiConfig, type LlmMessage, LlmError } from '../ai/provider.js';
import { assembleRoleContext, contextToSystemMessage } from '../ai/context.js';
import { assembleRoleFacts, factsToMessage } from '../ai/role-facts.js';
import { profileOf, profileToMessage } from '../ai/role-check-profiles.js';
import { hazardsToMessage } from '../ai/data-hazards.js';
import { verify } from '../ai/verifier.js';
import { fetchRoleCheckItem, buildRoleCheckFacts } from './role-check-items.page.js';
import { createJsonStore } from '../db/json-store.js';
import {
  buildBaselineText,
  parseAiJson,
  applyAiChanges,
  buildStructuredResultMulti,
  type PlanDoc,
  type AppliedChange,
  type DayMergeResult,
} from './schedule-adjust-merge.js';

export interface AiReviewRouteDef {
  path: string;
  method: 'POST';
  kind: 'command';
}

export const AI_REVIEW_PAGES: AiReviewRouteDef[] = [
  { path: 'ai/review', method: 'POST', kind: 'command' },
  { path: 'ai/decision', method: 'POST', kind: 'command' },
  { path: 'ai/status', method: 'POST', kind: 'command' },
  { path: 'ai/schedule-adjust', method: 'POST', kind: 'command' },
];

import { createHash } from 'node:crypto';

function hashOf(s: string): string {
  return createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 32);
}

/**
 * 真实表名白名单（给校验器 V9 用）：回答若声称查了某张表，必须是库里存在的。
 * 进程内缓存 10 分钟——表结构不会频繁变，避免每次核对都查 information_schema。
 */
let tableCache: { at: number; names: string[] } = { at: 0, names: [] };

async function knownTableNames(pool: Pool): Promise<string[]> {
  if (Date.now() - tableCache.at < 600_000 && tableCache.names.length) return tableCache.names;
  try {
    const r = await pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables
        where table_schema = 'public'
        union
        -- records_data 的 kind 也是真实数据源（如 legacy.full.temp_yfkqc），
        -- 回答引用它不算"未知表"（L2 实测误报，F42 修）
        select distinct regexp_replace(kind, '^legacy\.(full|schema)\.', '') as table_name
          from records_data`,
    );
    tableCache = { at: Date.now(), names: r.rows.map((x) => x.table_name.toLowerCase()) };
  } catch { /* 查不到就不做 V9，不阻塞核对 */ }
  return tableCache.names;
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

async function quotaUsed(pool: Pool, tenantKey: string): Promise<number> {
  const r = await pool.query<{ used: string }>(
    'select coalesce(sum(total_tokens),0)::text as used from ai_usage where tenant_id=$1',
    [tenantKey],
  );
  return Number(r.rows[0]?.used ?? 0);
}

export function createAiReviewHandlers(pool: Pool, cloudRoot: string): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  // 配置热加载：.env 是启动后写入的场景（用户填 key 不该要求重启服务）。
  // mtime 变化才重读——常驻请求零开销；读取失败回落上次配置。
  const envFile = join(cloudRoot, 'ai', '.env');
  let cfg: AiConfig = loadAiConfig(cloudRoot);
  let envMtime = 0;
  try { envMtime = statSync(envFile).mtimeMs; } catch { /* 无 .env */ }
  const refreshCfg = (): AiConfig => {
    try {
      const m = statSync(envFile).mtimeMs;
      if (m !== envMtime) {
        cfg = loadAiConfig(cloudRoot);
        envMtime = m;
      }
    } catch { /* 保持上次 */ }
    return cfg;
  };

  // ── POST ai/review：执行核对 ─────────────────────────────
  routes.set('POST ai/review', async (input: unknown) => {
    const b = bodyOf(input);
    const prompt = str(b.prompt) ?? '';
    const roleId = str(b.roleId) ?? '';
    // P11：带上员工 id/工号，用于校验「请求的角色族是否属于此人」——防止拿别人角色去核对
    const employeeId = str(b.employeeId) ?? '';
    const employeeCode = str(b.employeeCode) ?? '';
    const eventId = str(b.eventId) ?? randomUUID();
    // P15：本次核对的具体事项（前端点「核对」时带过来）——按 itemId 重取，作为可信事实注入
    const itemId = str(b.itemId) ?? '';

    if (!prompt.trim()) throw pageFail('INVALID_INPUT', '缺少 prompt（核对任务提示词）', 400);
    if (!roleId) throw pageFail('INVALID_INPUT', '缺少 roleId', 400);
    if (!refreshCfg().enabled) {
      throw pageFail('AI_MODULE_DISABLED', 'AI 模块未启用（cloud/ai/.env 缺失或 MES_AI_ENABLED=false）', 503);
    }

    const tenantId = currentTenantId();
    const tenantKey = String(tenantId);

    // 幂等回放：同 event_id 已消费 → 409（不重复调 provider、不重复计费）。
    // F28 隐 bug：早版 select 了不存在的 answer 列 → 查询报错被 .catch 吞掉 → 幂等检查失效，
    // 走到插入撞 23505 裸约束错误（用户看到的应是 409 而非数据库错误码）。
    const prior = await pool.query<{ total_tokens: string }>(
      'select total_tokens::text from ai_usage where tenant_id=$1 and event_id=$2 limit 1',
      [tenantKey, eventId],
    ).catch(() => null);
    if (prior && (prior.rowCount ?? 0) > 0) {
      throw pageFail('DUPLICATE_EVENT', `event_id 已消费（上次计费 ${prior.rows[0].total_tokens} tokens，幂等保护请更换 event_id）`, 409);
    }

    /**
     * 演练标记（2026-12-13 F49 修）：演练调用不得污染生产审计与生产配额。
     * 来源优先级：请求体 drillMode > 服务端环境变量 MES_DRILL_MODE。
     * 之前只认环境变量，drill 脚本从外部调用时全部写成 mode='live'，
     * 81 条演练记录混进生产审计（已按 event_id 前缀回标）。
     */
    const drillMode = b.drillMode === true || b.drillMode === 'true'
      || process.env.MES_DRILL_MODE === 'drill';

    // 配额（演练不吃生产配额：否则一次 L2 抽样就把当月额度耗掉；但读数照常回报）
    const limitRow = await pool.query<{ limit_tokens: string }>(
      'select limit_tokens::text from ai_quota where tenant_id=$1',
      [tenantKey],
    );
    const limit = limitRow.rows[0] ? Number(limitRow.rows[0].limit_tokens) : (cfg.quotaTokens || 200000);
    const used = await quotaUsed(pool, tenantKey);
    if (!drillMode && used >= limit) {
      throw pageFail('AI_QUOTA_EXCEEDED', `配额已用尽（${used}/${limit} tokens）`, 429);
    }

    // 上下文 + 调 provider
    const cfgNow = refreshCfg();
    // 工号优先解析成员工 UUID（前端登录态只稳定带工号；同名员工不能靠姓名匹配）
    let empId = employeeId;
    if (!empId && employeeCode) {
      const er = await pool.query<{ id: string }>(
        'select id::text from employee where tenant_id=$1 and code=$2 limit 1',
        [tenantId, employeeCode],
      );
      empId = er.rows[0]?.id ?? '';
    }
    const ctx = await assembleRoleContext(pool, tenantId, roleId, empId || undefined);
    // 越权闸：该员工的在职任职不在此角色族 → 拒绝（否则 AI 会按别人的岗位边界给建议）
    if (empId && ctx.employeeMatchesRole === false) {
      throw pageFail('ROLE_MISMATCH',
        '该员工的有效任职不属于此角色族：不能用别人的岗位引导核对', 403);
    }
    // P14：按岗位装配可逐行核对的真业务事实（采购未收满行 / 未交订单无排产 / 本人派工 vs 报工）
    const facts = await assembleRoleFacts(pool, tenantId, roleId, empId || undefined);
    // P15：本次核对对象（按 itemId 从规则重取）——必须进事实块，
    // 否则 AI 只能说「这是指令给的、我无法验证」，事项功能等于白做（2026-12-13 修）
    const picked = itemId
      ? await fetchRoleCheckItem(pool, tenantId, roleId, itemId, { employeeCode })
      : { item: null, lines: [] as string[] };
    if (picked.lines.length) {
      facts.lines = [
        '',
        '【本次核对对象 · 规则层现算（可信事实，不是用户杜撰，可直接引用）】',
        ...picked.lines,
        '以上为规则层现算结果；与下方岗位事实块冲突时，必须指出冲突并说明各自口径，不得只挑一个。',
        ...facts.lines,
      ];
      facts.hasDetail = true;
    }
    // P15：role-facts 兜底（没装配逐行明细）的族，改用事项层事实——两层同源，避免
    // AI 看到「本岗暂无数据源」而把事项数字当成用户杜撰（2026-12-13 修）
    const profile = profileOf(roleId);
    if (!facts.hasDetail && profile?.rules.length) {
      const own = await buildRoleCheckFacts(pool, tenantId, roleId, employeeCode, 5);
      if (own.length) {
        facts.lines = [
          ...facts.lines.filter((l) => !/暂无(逐行)?核对?数据源|暂无接入|未接入/.test(l)),
          '',
          '【本岗可核对事项（规则层现算，可信）】',
          ...own,
        ];
        facts.hasDetail = true;
      }
    }
    const ruleBlock = profile ? profileToMessage(profile) : '';
    const hazardBlock = hazardsToMessage(profile?.hazards);
    const messages: LlmMessage[] = [
      {
        role: 'system',
        content: contextToSystemMessage(ctx, prompt) + ruleBlock + hazardBlock + factsToMessage(facts),
      },
      {
        role: 'user',
        content: '请按上述边界与闸门执行核对：①先声明本次覆盖哪几域、不覆盖哪几域；'
          + '②逐条给结论（单号 + 数值 + 一致/差多少）；③取数里没有的维度写「未取得」并说明原因。\n'
          + `核对指令：${prompt}`,
      },
    ];
    let result;
    try {
      result = await callLlm(cfg, messages, { timeoutMs: 60_000 });
    } catch (e) {
      // provider 偶发空返回（L2 演练实测 AI_BAD_RESPONSE）：重试一次，仍失败才报错
      const retriable = e instanceof LlmError && /BAD_RESPONSE|无 content|timeout/i.test(e.message);
      if (!retriable) {
        if (e instanceof LlmError) throw pageFail(e.code, e.message, e.status);
        throw pageFail('AI_FAILED', e instanceof Error ? e.message : String(e), 502);
      }
      try {
        result = await callLlm(cfg, messages, { timeoutMs: 90_000 });
      } catch (e2) {
        if (e2 instanceof LlmError) throw pageFail(e2.code, `重试后仍失败：${e2.message}`, e2.status);
        throw pageFail('AI_FAILED', e2 instanceof Error ? e2.message : String(e2), 502);
      }
    }

    // 计费（ai_quota 行保证存在——0015 已 insert；防御性 upsert）
    await pool.query(
      `insert into ai_quota (tenant_id, limit_tokens) values ($1, $2)
       on conflict (tenant_id) do nothing`,
      [tenantKey, cfg.quotaTokens || 200000],
    );
    await pool.query(
      `insert into ai_usage (id, tenant_id, event_id, model, input_tokens, cached_tokens, output_tokens, total_tokens)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), tenantKey, eventId, result.model,
       result.usage.inputTokens, result.usage.cachedTokens, result.usage.outputTokens,
       result.usage.inputTokens + result.usage.outputTokens],
    );

    // P15：确定性校验（V1–V9）——人工采纳前先把能算的算一遍
    const empNameRow = empId
      ? await pool.query<{ name: string | null }>(
        'select name from employee where tenant_id=$1 and id=$2::uuid limit 1', [tenantId, empId])
      : null;
    const allowedNames = [empNameRow?.rows[0]?.name ?? ''].filter(Boolean);
    const knownTables = await knownTableNames(pool);
    const verdict = verify({
      answer: result.content,
      factLines: facts.lines,
      must: profile?.must ?? [],
      allowedNames,
      knownTables,
      // 分级：规则块/陷阱/事项 = 可信；prompt = 核对指令（单号只 warn、数值不认）
      extraTexts: [ruleBlock, hazardBlock, ...picked.lines],
      promptTexts: [prompt],
      // 陷阱是客观事实（字段不可用），不按岗位裁剪——否则某岗引用 status 判进度会漏检（F46 修）
      hazards: undefined,
    });
    // 审计留痕（可回溯：看到哪些事实、给出什么、被判什么）
    await pool.query(
      `insert into ai_review_audit
         (tenant_id, mode, event_id, role_id, employee_code, prompt_hash, answer, verdict, hits, facts_count, model,
          input_tokens, output_tokens)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [tenantId, drillMode ? 'drill' : 'live', eventId, roleId,
       employeeCode || null, hashOf(prompt), result.content, verdict.verdict,
       verdict.hits.map((h) => `${h.code}: ${h.detail}`),
       facts.lines.length, result.model, result.usage.inputTokens, result.usage.outputTokens],
    ).catch(() => { /* 审计失败不影响核对结果，但下轮演练会暴露 */ });

    return {
      eventId,
      answer: result.content,
      verdict,
      model: result.model,
      usage: result.usage,
      quota: { used: used + result.usage.inputTokens + result.usage.outputTokens, limit },
      context: {
        roleId, positions: ctx.positions.length, site: ctx.site,
        factsRows: facts.lines.length, factsDetail: facts.hasDetail,
        checkItem: picked.item ? { id: picked.item.id, title: picked.item.title } : null,
      },
    };
  });

  // ── POST ai/decision：采纳动线第一级（留痕，不碰业务表）─────────
  routes.set('POST ai/decision', async (input: unknown) => {
    const b = bodyOf(input);
    const roleId = str(b.roleId) ?? '';
    const taskKey = str(b.taskKey) ?? '';
    const decision = str(b.decision) ?? '';
    const suggestionDigest = (str(b.suggestionDigest) ?? '').slice(0, 500);
    const decidedRole = str(b.decidedRole) ?? '';

    if (!roleId) throw pageFail('INVALID_INPUT', '缺少 roleId', 400);
    if (!taskKey) throw pageFail('INVALID_INPUT', '缺少 taskKey', 400);
    if (decision !== 'adopt' && decision !== 'reject') {
      throw pageFail('INVALID_INPUT', 'decision 只能是 adopt / reject', 400);
    }
    const tenantId = currentTenantId();
    await pool.query(
      `insert into ai_review_decision (id, tenant_id, role_id, task_key, decision, suggestion_digest, decided_role)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), tenantId, roleId, taskKey, decision, suggestionDigest, decidedRole || null],
    );
    return { ok: true, decision, note: '已留痕（ai_review_decision）；跨域回写业务表属协同专题（H6）审批动线，本端点不代行。' };
  });

  // ── POST ai/schedule-adjust：排班增量调整（2026-12-15，单日 / 连续多日）
  // 日期范围：body.dates[] 优先；否则从提示词解析（"YYYY-MM-DD 至 YYYY-MM-DD" 或 "从今天起…N 天"），默认 body.date 当日，最多 7 天。
  // 多日：逐日取 schedulePlanDay 全量基线，按天分别用当日完整基线调 AI（避免多日基线撑爆上下文），
  // 各日 changes 独立校验套用到各自基线 → mergedPlans{date: PlanDoc}；采纳写进同一份草案（planDates 多日）。
  routes.set('POST ai/schedule-adjust', async (input: unknown) => {
    const b = bodyOf(input);
    const prompt = str(b.prompt) ?? '';
    const date = str(b.date) ?? '';
    const eventId = str(b.eventId) ?? randomUUID();

    if (!prompt.trim()) throw pageFail('INVALID_INPUT', '缺少 prompt（排班调整要求）', 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw pageFail('INVALID_INPUT', '缺少 date（要调整的排班日期）', 400);

    if (!refreshCfg().enabled) {
      throw pageFail('AI_MODULE_DISABLED', 'AI 模块未启用（cloud/ai/.env 缺失或 MES_AI_ENABLED=false）', 503);
    }
    const tenantId = currentTenantId();
    const tenantKey = String(tenantId);

    // 幂等：同 event_id 已消费 → 409
    const prior = await pool.query<{ total_tokens: string }>(
      'select total_tokens::text from ai_usage where tenant_id=$1 and event_id=$2 limit 1',
      [tenantKey, eventId],
    ).catch(() => null);
    if (prior && (prior.rowCount ?? 0) > 0) {
      throw pageFail('DUPLICATE_EVENT', `event_id 已消费（上次计费 ${prior.rows[0].total_tokens} tokens）`, 409);
    }

    // 配额
    const limitRow = await pool.query<{ limit_tokens: string }>(
      'select limit_tokens::text from ai_quota where tenant_id=$1', [tenantKey],
    );
    const limit = limitRow.rows[0] ? Number(limitRow.rows[0].limit_tokens) : (cfg.quotaTokens || 200000);
    const used = await quotaUsed(pool, tenantKey);
    if (used >= limit) {
      throw pageFail('AI_QUOTA_EXCEEDED', `配额已用尽（${used}/${limit} tokens）`, 429);
    }

    // ── 解析本次调整日期（单日 / 多日）
    const addDaysIso = (iso: string, n: number): string => {
      const d = new Date(`${iso}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + n);
      return d.toISOString().slice(0, 10);
    };
    const cnNum = (raw: string): number | null => {
      if (/^\d+$/.test(raw)) return Number(raw);
      const map: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
      return map[raw] ?? null;
    };
    const requestedDates = (): string[] => {
      const explicit = Array.isArray(b.dates)
        ? (b.dates as unknown[]).map((x) => String(x ?? '').trim()).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x))
        : [];
      let ds: string[] = [...new Set(explicit)].sort();
      if (!ds.length) {
        const range = prompt.match(/(\d{4})-(\d{1,2})-(\d{1,2})\s*(?:至|到|~|～|—|–|-)\s*(\d{4})-(\d{1,2})-(\d{1,2})/);
        if (range) {
          const from = `${range[1]}-${range[2].padStart(2, '0')}-${range[3].padStart(2, '0')}`;
          const to = `${range[4]}-${range[5].padStart(2, '0')}-${range[6].padStart(2, '0')}`;
          if (from <= to) {
            let cur = from;
            for (let g = 0; cur <= to && g < 31; g += 1) { ds.push(cur); cur = addDaysIso(cur, 1); }
          }
        }
      }
      if (!ds.length) {
        const dm = prompt.match(/(?:从今天起|从今天开始|连续|连休|请假|请\s*(?:病假|事假|年假|休假)|病假|事假|休假)[^。\n]{0,14}?([0-9一二两三四五六七八九十]+)\s*天/);
        const n = dm ? cnNum(dm[1]) : null;
        if (n && n > 1) ds = Array.from({ length: Math.min(n, 31) }, (_, i) => addDaysIso(date, i));
      }
      if (!ds.length) ds = [date];
      return ds;
    };
    const wantDates = requestedDates();
    if (wantDates.length > 7) {
      throw pageFail('INVALID_INPUT', `一次最多调整 7 天（识别到 ${wantDates.length} 天：${wantDates.join('、')}）`, 400);
    }

    // ── 基线：逐日优先读正式排期 schedulePlanRelease（2026-12-16），没有才读 schedulePlanDay
    const planRows = await pool.query<{ key: string; kind: string; doc: any }>(
      `select key, kind, doc from records_data
        where tenant_id=$1::uuid and kind in ('schedulePlanDay','schedulePlanRelease') and key = ANY($2::text[])`,
      [tenantId, wantDates],
    );
    const basePlanByDate = new Map<string, PlanDoc>();
    const releasePlanByDate = new Map<string, PlanDoc>();
    for (const row of planRows.rows) {
      const doc = row.doc as PlanDoc;
      if (doc && Array.isArray(doc.assignments) && doc.assignments.length) {
        doc.date = doc.date || row.key;
        (row.kind === 'schedulePlanRelease' ? releasePlanByDate : basePlanByDate).set(row.key, doc);
      }
    }
    const planByDate = new Map<string, PlanDoc>();
    const usedReleaseDates: string[] = [];
    for (const d of wantDates) {
      const rel = releasePlanByDate.get(d);
      const base = basePlanByDate.get(d);
      if (rel) { planByDate.set(d, rel); usedReleaseDates.push(d); }
      else if (base) planByDate.set(d, base);
    }
    const usableDates = wantDates.filter((d) => planByDate.has(d));
    if (!usableDates.length) {
      throw pageFail('NO_BASELINE', `${wantDates.join('、')} 没有排班基线（schedulePlanDay），无法做增量调整`, 400);
    }
    const preWarnings: string[] = wantDates
      .filter((d) => !planByDate.has(d))
      .map((d) => `${d}：没有排班基线（schedulePlanDay），本日不纳入本次调整。`);
    const multiDay = usableDates.length > 1;

    const systemPrompt = [
      '你是铝制品制造工厂的排班助手。用户给你某一天的【完整排班基线】和【调整要求】。',
      '基线是系统按工厂日常规则自动排出的「默认结果」，不是不可改的规则。字段含义：',
      '- 每条任务：#编号、班组/班次/时段、师傅（工号）、工序、订单、数量、工时、订单优先级/交期。',
      '- 师傅名后的「必排」：该师傅近 7 天全勤，系统默认优先安排，只是一个默认条件。',
      '- 默认按每人 8 小时标准班排满，也是默认条件，不是上限。',
      '',
      '判断优先级：',
      '1. 客观事实与用户明确要求优先：如某师傅请假/不在岗、用户点名的人或单、用户指定的处理办法。',
      '   与基线默认条件冲突时，按事实和用户要求改，并同步维护受影响的条件（如请假者当天全部任务移出，',
      '   其必排标记、工时、负荷一并清掉；不影响其他师傅的既有安排）。',
      '2. 未被事实/用户要求触动的部分，按基线默认条件自行维护，保持其余安排稳定。',
      '3. 数据边界：只能引用基线里出现的人员、订单、任务和工序；时段限 00:00–24:00 且开始早于结束；不得编造。',
      '4. 一次调用只提供你【本次处理日期】这一天的基线，只输出这一天的 changes。用户要求可能跨多天（如连续请假 3 天），',
      '   系统会按天分别调用你处理每一天：你只需把该要求落到本次处理日期这一天（如请假者当天全部任务移出），',
      '   不要以「只调今天」为由推脱，也不要编造其他日期的调整。',
      '',
      '输出 changes（每项一个对象），定位方式：',
      '- 单条任务：用 "ref": 编号',
      '- 按人整批（defer / leave 可省略 ref）：用 "employeeName": "姓名"，作用于该人当日全部任务',
      '- 按订单整批（defer 可省略 ref）：用 "orderNo": "订单号"，作用于该订单当日全部任务',
      '动作：',
      '- defer 顺延/移出当天：{"ref":编号,"action":"defer","note":"..."} 或 {"action":"defer","employeeName":"姓名","note":"..."}',
      '- leave 缺勤（该人当日全部任务移出）：{"action":"leave","employeeName":"姓名","note":"..."}',
      '- move 改时段：{"ref":编号,"action":"move","start":"HH:MM","end":"HH:MM","note":"..."}',
      '- reassign 改派：{"ref":编号,"action":"reassign","employeeName":"基线中的姓名","start":"HH:MM","end":"HH:MM","note":"..."}（start/end 可省略）',
      '- add 新增任务：{"action":"add","employeeName":"姓名","start":"HH:MM","end":"HH:MM","orderNo":"订单号","opName":"工序名","qty":数量,"note":"..."}',
      '凡按事实或用户要求应该动的都要写出来，可用整批写法一条覆盖全部；不要因为条数多或篇幅长只列一部分、把其余写在 note 里；不要复述未改动任务。',
      '基线没有依据的信息不要编造，在 note/impact 里说明；无法落地时 changes 给空数组并如实说明。',
      '输出必须是单个 JSON 对象：不要 markdown 代码块、不要任何 JSON 之外的文字。格式：',
      '{"headline":"一句话结论（≤60字）",',
      ' "intent":{"label":"这一版按什么排","why":["2-3条"],"gain":["1-3条"],"cost":["1-3条"]},',
      ' "alternatives":[{"name":"A · 侧重","tag":"交期/成本/交付","points":["1-2条"],"cost":"代价一句话","best":"什么情况选它","recommended":true}],',
      ' "impact":"影响面（改动条数、涉及订单交期、班组工时变化；≤120字）",',
      ' "changes":[...]}',
      'alternatives 给 2-3 个不同侧重的排法（同一批活的不同取舍），其中恰好一个 recommended:true——就是你推荐并已在 changes 落地的这套。',
    ].join('\n');

    const callOneDay = async (d: string, planDoc: PlanDoc) => {
      const baselineText = buildBaselineText(planDoc);
      const otherNote = multiDay
        ? `（${d} 是本次 ${usableDates.length} 天中的一天：${usableDates.join('、')}；系统会逐天分别调用你，本次只输出 ${d} 当天的调整）`
        : '';
      const messages: LlmMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `${baselineText.text}\n\n【用户的调整要求】\n${prompt}\n\n【本次处理日期】${d}${otherNote}\n请基于以上 ${d} 的完整基线做调整，只输出一个 JSON 对象。` },
      ];
      let result: Awaited<ReturnType<typeof callLlm>>;
      try {
        result = await callLlm(cfg, messages, { timeoutMs: 150_000, temperature: 0.1, maxTokens: 16384 });
      } catch (e) {
        const retriable = e instanceof LlmError && /BAD_RESPONSE|无 content|timeout/i.test(e.message);
        if (!retriable) {
          if (e instanceof LlmError) throw pageFail(e.code, `${d}：${e.message}`, e.status);
          throw pageFail('AI_FAILED', `${d}：${e instanceof Error ? e.message : String(e)}`, 502);
        }
        try { result = await callLlm(cfg, messages, { timeoutMs: 180_000, temperature: 0.1, maxTokens: 16384 }); }
        catch (e2) {
          if (e2 instanceof LlmError) throw pageFail(e2.code, `${d} 重试后仍失败：${e2.message}`, e2.status);
          throw pageFail('AI_FAILED', `${d}：${e2 instanceof Error ? e2.message : String(e2)}`, 502);
        }
      }
      return result;
    };

    // 逐日并行调用（每天各自的全量基线；任一天失败不阻塞其余天，最后汇总）
    const calls = await Promise.all(usableDates.map(async (d) => {
      try {
        const result = await callOneDay(d, planByDate.get(d)!);
        return { d, ok: true as const, result };
      } catch (e) {
        return { d, ok: false as const, error: e };
      }
    }));
    type OkCall = { d: string; ok: true; result: Awaited<ReturnType<typeof callOneDay>> };
    const okCalls = calls.filter((x): x is OkCall => x.ok);
    if (!okCalls.length) throw (calls[0] as { error?: unknown }).error ?? pageFail('AI_FAILED', 'AI 调用全部失败', 502);

    // 计费（逐日 token 汇总为一条 ai_usage，event_id 仍为 sched-<eventId>）
    const sumIn = okCalls.reduce((s, x) => s + x.result.usage.inputTokens, 0);
    const sumOut = okCalls.reduce((s, x) => s + x.result.usage.outputTokens, 0);
    const sumCached = okCalls.reduce((s, x) => s + (x.result.usage.cachedTokens ?? 0), 0);
    const modelName = okCalls[0].result.model;
    await pool.query(
      `insert into ai_quota (tenant_id, limit_tokens) values ($1, $2) on conflict (tenant_id) do nothing`,
      [tenantKey, cfg.quotaTokens || 200000],
    );
    await pool.query(
      `insert into ai_usage (id, tenant_id, event_id, model, input_tokens, cached_tokens, output_tokens, total_tokens)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), tenantKey, `sched-${eventId}`, modelName, sumIn, sumCached, sumOut, sumIn + sumOut],
    );

    // 逐日解析 + 校验套用
    const warnings: string[] = [...preWarnings];
    const dayResults: DayMergeResult[] = [];
    const appliedAll: AppliedChange[] = [];
    const answers: string[] = [];
    let primaryJson: Record<string, unknown> | null = null;
    for (const call of calls) {
      if (!call.ok) {
        const msg = call.error instanceof Error ? call.error.message : String(call.error);
        warnings.push(`${call.d}：AI 调用失败（${msg}），本日未套用调整。`);
        continue;
      }
      answers.push(call.result.content);
      const aiJson = parseAiJson(call.result.content);
      if (!aiJson) {
        warnings.push(`${call.d}：AI 返回内容不是可解析的 JSON 调整（本日未套用，可重试）。`);
        continue;
      }
      if (!primaryJson) primaryJson = aiJson;
      const planDoc = planByDate.get(call.d)!;
      const merged = applyAiChanges(planDoc, aiJson.changes, { eventId });
      for (const w of merged.warnings) warnings.push(`${call.d}：${w}`);
      appliedAll.push(...merged.applied);
      dayResults.push({ plan: planDoc, merged: merged.mergedPlan, applied: merged.applied, warnings: merged.warnings });
    }

    const firstPlan = dayResults[0]?.plan ?? planByDate.get(usableDates[0])!;
    const baseResp = {
      eventId,
      date: firstPlan.date,
      dates: usableDates,
      baselineSource: usedReleaseDates.length ? 'schedulePlanRelease' : 'schedulePlanDay',
      baselineAssignments: firstPlan.assignments.length,
      baselineTeams: new Set(firstPlan.assignments.map((a) => a.team)).size,
      answer: answers.join('\n\n'),
      model: modelName,
      usage: { inputTokens: sumIn, cachedTokens: sumCached, outputTokens: sumOut },
      quota: { used: used + sumIn + sumOut, limit },
    };

    if (!primaryJson || !dayResults.length) {
      return {
        ...baseResp,
        parsed: null,
        runId: null,
        canAdopt: false,
        changes: [],
        warnings,
        note: warnings.length
          ? `没有可落地的 AI 调整（${warnings.slice(0, 3).join('；')}）；本次不能生成整合排期，可重试。`
          : 'AI 返回内容不是可解析的 JSON 调整（已原样展示文字结果）；本次不能生成整合排期，可重试。',
      };
    }

    const structured = buildStructuredResultMulti(primaryJson, dayResults, appliedAll, warnings);
    const mergedPlans: Record<string, Record<string, unknown>> = {};
    for (const x of dayResults) mergedPlans[x.plan.date] = x.merged;
    const mergedPlanFirst = mergedPlans[firstPlan.date];

    // 有可落地调整 → 暂存本次运行（采纳时服务端直接把 mergedPlans 写进独立草案；请求体只有小 JSON，不经过 256KB 限制）
    let runId: string | null = null;
    if (appliedAll.length > 0) {
      const store = createJsonStore({ db: pool, tenantId, now: () => new Date() });
      const runDates = dayResults.map((x) => x.plan.date);
      const runDoc = {
        eventId,
        date: runDates[0],
        dates: runDates,
        model: modelName,
        prompt,
        createdAt: new Date().toISOString(),
        baseline: {
          date: firstPlan.date,
          dates: runDates,
          ruleVersion: firstPlan.ruleVersion ?? null,
          generatedAt: firstPlan.generatedAt ?? null,
          assignments: firstPlan.assignments.length,
        },
        baselineByDate: Object.fromEntries(dayResults.map((x) => [x.plan.date, {
          ruleVersion: x.plan.ruleVersion ?? null,
          generatedAt: x.plan.generatedAt ?? null,
          assignments: x.plan.assignments.length,
        }])),
        parsed: structured,
        changes: appliedAll,
        warnings,
        mergedPlans,
        mergedPlan: mergedPlanFirst,
      };
      try { await store.insert('scheduleAdjustRun', eventId, runDoc); }
      catch { await store.put('scheduleAdjustRun', eventId, runDoc); }
      runId = eventId;
    }

    return {
      ...baseResp,
      runId,
      canAdopt: !!runId,
      parsed: structured,
      changes: appliedAll,
      warnings,
      mergedSummary: mergedPlanFirst.summary,
      note: appliedAll.length
        ? `AI 增量调整已逐条校验并套用到 ${dayResults.length > 1 ? `${dayResults.length} 天（${dayResults.map((x) => x.plan.date).join('、')}）` : `${firstPlan.date} 基线`}（生成整合排期）；采纳前不改动任何排班数据。`
        : 'AI 没有给出可套用的调整项（或全部调整被校验拦截）；本次不生成整合排期，可修改提示词重排。',
    };
  });

  // ── POST ai/status：模块状态（前端探测用；不泄 key）────────────
  routes.set('POST ai/status', async () => {
    const safe = redactConfig(refreshCfg());
    const tenantId = currentTenantId();
    const tenantKey = String(tenantId);
    const limitRow = await pool.query<{ limit_tokens: string }>(
      'select limit_tokens::text from ai_quota where tenant_id=$1', [tenantKey],
    ).catch(() => null);
    const used = limitRow ? await quotaUsed(pool, tenantKey) : 0;
    return { ...safe, quota: { used, limit: limitRow?.rows[0] ? Number(limitRow.rows[0].limit_tokens) : null } };
  });

  return routes;
}
