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

export interface AiReviewRouteDef {
  path: string;
  method: 'POST';
  kind: 'command';
}

export const AI_REVIEW_PAGES: AiReviewRouteDef[] = [
  { path: 'ai/review', method: 'POST', kind: 'command' },
  { path: 'ai/decision', method: 'POST', kind: 'command' },
  { path: 'ai/status', method: 'POST', kind: 'command' },
];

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
    const eventId = str(b.eventId) ?? randomUUID();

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

    // 配额
    const limitRow = await pool.query<{ limit_tokens: string }>(
      'select limit_tokens::text from ai_quota where tenant_id=$1',
      [tenantKey],
    );
    const limit = limitRow.rows[0] ? Number(limitRow.rows[0].limit_tokens) : (cfg.quotaTokens || 200000);
    const used = await quotaUsed(pool, tenantKey);
    if (used >= limit) {
      throw pageFail('AI_QUOTA_EXCEEDED', `配额已用尽（${used}/${limit} tokens）`, 429);
    }

    // 上下文 + 调 provider
    const cfgNow = refreshCfg();
    const ctx = await assembleRoleContext(pool, tenantId, roleId);
    const messages: LlmMessage[] = [
      { role: 'system', content: contextToSystemMessage(ctx, prompt) },
      { role: 'user', content: `请按上述边界执行核对指令并输出三段式结果。\n核对指令：${prompt}` },
    ];
    let result;
    try {
      result = await callLlm(cfg, messages, { timeoutMs: 60_000 });
    } catch (e) {
      if (e instanceof LlmError) throw pageFail(e.code, e.message, e.status);
      throw pageFail('AI_FAILED', e instanceof Error ? e.message : String(e), 502);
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

    return {
      eventId,
      answer: result.content,
      model: result.model,
      usage: result.usage,
      quota: { used: used + result.usage.inputTokens + result.usage.outputTokens, limit },
      context: { roleId, positions: ctx.positions.length, site: ctx.site },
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
