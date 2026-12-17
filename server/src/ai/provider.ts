/**
 * ai/provider.ts —— LLM Provider（F28 ②：可插拔增值模块的 provider 层）。
 *
 * 当前实现：DeepSeek（OpenAI 兼容协议 /chat/completions），fetch 直调、零新依赖。
 * 换 provider = 换 .env 三行（PROVIDER/BASE_URL/MODEL），本文件不用动；
 * 非 OpenAI 兼容的 provider 再实现一个 LlmProvider 注册进来。
 *
 * 密钥纪律（复制 IM SecretKey 模式，见 cloud/ai/.env.example 头注释）：
 *   key 只进进程内存；不下发前端、不落库、不进日志（错误路径打 ***）。
 */
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export interface AiConfig {
  enabled: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  quotaTokens: number;
  /** 配置来源（排障用）：'env-file' | 'env-var' | 'disabled' */
  source: string;
}

const PLACEHOLDER = 'replace_with_your_deepseek_key';

/** 读 cloud/ai/.env（K=V 逐行；# 注释；不支持引号转义——够用且可预测）。 */
function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, 'utf-8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (v.length > 0) out[k] = v;
  }
  return out;
}

/**
 * 装配 AI 配置。优先级：环境变量 > cloud/ai/.env > disabled。
 * key 为空或占位符 → enabled=false（增值模块缺配置不拖垮主服务）。
 */
export function loadAiConfig(cloudRoot: string): AiConfig {
  const file = join(cloudRoot, 'ai', '.env');
  const fromFile = readEnvFile(file);
  const env = process.env;
  // .env 文件键名允许两种形态：MES_AI_API_KEY（模板形态，带前缀）或 AI_API_KEY（短形态）。
  // F28 隐 bug：模板键带前缀而代码只查短形态 → 填了 key 也 disabled。两形态都兼容。
  const pick = (k: string): string | undefined =>
    env[`MES_${k}`] ?? fromFile[`MES_${k}`] ?? fromFile[k];

  const apiKey = pick('AI_API_KEY') ?? '';
  const enabledFlag = pick('AI_ENABLED');
  const quotaRaw = pick('AI_QUOTA_TOKENS');

  const keyUsable = apiKey.length > 0 && apiKey !== PLACEHOLDER;
  const enabled = (enabledFlag ?? 'true') !== 'false' && keyUsable;

  return {
    enabled,
    provider: pick('AI_PROVIDER') ?? 'deepseek',
    baseUrl: pick('AI_BASE_URL') ?? 'https://api.deepseek.com',
    model: pick('AI_MODEL') ?? 'deepseek-chat',
    apiKey: keyUsable ? apiKey : '',
    quotaTokens: quotaRaw ? Number(quotaRaw) || 0 : 0,
    source: !keyUsable ? 'disabled' : (env.MES_AI_API_KEY ? 'env-var' : 'env-file'),
  };
}

/** 遮蔽密钥的日志安全视图。 */
export function redactConfig(c: AiConfig): Record<string, unknown> {
  return {
    enabled: c.enabled,
    provider: c.provider,
    baseUrl: c.baseUrl,
    model: c.model,
    apiKey: c.apiKey ? '***' : '',
    quotaTokens: c.quotaTokens,
    source: c.source,
  };
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

export interface LlmResult {
  content: string;
  usage: LlmUsage;
  model: string;
}

export class LlmError extends Error {
  constructor(
    readonly code:
      | 'AI_MODULE_DISABLED'
      | 'AI_HTTP_ERROR'
      | 'AI_RATE_LIMITED'
      | 'AI_TIMEOUT'
      | 'AI_BAD_RESPONSE',
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

/** 调 provider（OpenAI 兼容 /chat/completions）。超时 60s；429 → AI_RATE_LIMITED。 */
export async function callLlm(
  cfg: AiConfig,
  messages: LlmMessage[],
  opts: { timeoutMs?: number; temperature?: number; maxTokens?: number } = {},
): Promise<LlmResult> {
  if (!cfg.enabled) throw new LlmError('AI_MODULE_DISABLED', 'AI 模块未启用（无 .env 或 MES_AI_ENABLED=false）', 503);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature: opts.temperature ?? 0.2,
        stream: false,
        // 推理模型（deepseek-v4-flash 等）不传 max_tokens 时默认上限太短：
        // 全部 token 花在 reasoning_content、content 为空（实测 PONG 用了 132 completion）。
        // 给足上限让 answer 出来；非推理模型不受影响。
        // 2026-12-13 L2 演练：ROLE-25（跨部门长事实）与 ROLE-04 出现 content 空返回——
        // 4096 被 reasoning 吃光。提到 8192，并让空返回带 finish_reason 便于诊断。
        max_tokens: opts.maxTokens ?? 8192,
      }),
      signal: controller.signal,
    });
    if (res.status === 429) throw new LlmError('AI_RATE_LIMITED', 'provider 限流（429）', 429);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LlmError('AI_HTTP_ERROR', `provider HTTP ${res.status}（key 已遮蔽；body 前 200 字：${text.slice(0, 200)}）`, 502);
    }
    const d = (await res.json()) as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number };
    };
    const content = d.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.length === 0) {
      const fr = d.choices?.[0]?.finish_reason ?? '未知';
      const rc = (d.choices?.[0]?.message?.reasoning_content ?? '').length;
      const done = d.usage?.completion_tokens ?? 0;
      throw new LlmError('AI_BAD_RESPONSE',
        `provider 返回体无 content（finish_reason=${fr}，reasoning ${rc} 字，completion ${done} tokens）`);
    }
    return {
      content,
      model: cfg.model,
      usage: {
        inputTokens: d.usage?.prompt_tokens ?? 0,
        cachedTokens: d.usage?.prompt_cache_hit_tokens ?? 0,
        outputTokens: d.usage?.completion_tokens ?? 0,
      },
    };
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (e instanceof Error && e.name === 'AbortError') throw new LlmError('AI_TIMEOUT', `provider 超时（>${timeoutMs}ms）`, 504);
    throw new LlmError('AI_HTTP_ERROR', `provider 调用失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
  }
}
// reload probe 1797126589
