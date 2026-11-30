import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * Q3-wake-rules (module I-RULE, domain im)
 *
 * 唤醒规则：把上游 entry_event（由 T-Q1-entry-adapter 的 toEntryEvent 归一）
 * 与规则表匹配，决定是否唤醒 / 唤醒目标 / 优先级。
 *
 * 分层（同文件内）：
 *  - handler: 入参校验 + 编排，返回统一错误码
 *  - service: 规则匹配业务
 *  - repo:    规则表加载（wake.json）
 */

export type EntrySource = 'im' | 'web' | 'api';

/** 上游 T-Q1-entry-adapter 归一后的 entry_event 形状（本卡只消费，不修改） */
export interface EntryEvent {
  source: EntrySource;
  /** 会话/通道标识 */
  channel: string;
  /** 发送者标识 */
  sender: string;
  /** 文本内容 */
  text: string;
  /** 事件时间戳（ms） */
  ts: number;
}

export interface WakeRule {
  id: string;
  /** 匹配来源，缺省表示任意来源 */
  source?: EntrySource;
  /** 匹配通道，缺省表示任意通道 */
  channel?: string;
  /** 文本必须包含的关键词（全部命中） */
  keywords?: string[];
  /** 文本正则（字符串形式，编译失败视为规则非法） */
  pattern?: string;
  /** 命中后的唤醒目标 */
  target: string;
  /** 优先级，数值越大越优先 */
  priority: number;
  /** 是否启用 */
  enabled: boolean;
}

export interface WakeRuleSet {
  version: number;
  rules: WakeRule[];
}

export interface WakeDecision {
  wake: boolean;
  /** 命中的规则 id，未命中为 null */
  ruleId: string | null;
  /** 唤醒目标，未命中为 null */
  target: string | null;
  priority: number;
}

export type WakeErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_RULE_SET'
  | 'RULE_SET_NOT_FOUND';

export interface WakeError {
  ok: false;
  code: WakeErrorCode;
  message: string;
}

export interface WakeOk {
  ok: true;
  decision: WakeDecision;
}

export type WakeResult = WakeOk | WakeError;

/* ------------------------------------------------------------------ */
/* repo: 规则表加载                                                    */
/* ------------------------------------------------------------------ */

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_RULE_PATH = join(HERE, 'wake.json');

function isEntrySource(v: unknown): v is EntrySource {
  return v === 'im' || v === 'web' || v === 'api';
}

function validateRule(raw: unknown, index: number): WakeRule {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`rule[${index}] is not an object`);
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || r.id.length === 0) {
    throw new Error(`rule[${index}].id must be a non-empty string`);
  }
  if (r.source !== undefined && !isEntrySource(r.source)) {
    throw new Error(`rule[${index}].source is invalid`);
  }
  if (r.channel !== undefined && typeof r.channel !== 'string') {
    throw new Error(`rule[${index}].channel must be a string`);
  }
  if (r.keywords !== undefined) {
    if (!Array.isArray(r.keywords) || r.keywords.some((k) => typeof k !== 'string')) {
      throw new Error(`rule[${index}].keywords must be string[]`);
    }
  }
  if (r.pattern !== undefined) {
    if (typeof r.pattern !== 'string') {
      throw new Error(`rule[${index}].pattern must be a string`);
    }
    try {
      // 编译校验，非法正则直接拒绝
      new RegExp(r.pattern);
    } catch {
      throw new Error(`rule[${index}].pattern is not a valid RegExp`);
    }
  }
  if (typeof r.target !== 'string' || r.target.length === 0) {
    throw new Error(`rule[${index}].target must be a non-empty string`);
  }
  if (typeof r.priority !== 'number' || !Number.isFinite(r.priority)) {
    throw new Error(`rule[${index}].priority must be a finite number`);
  }
  if (typeof r.enabled !== 'boolean') {
    throw new Error(`rule[${index}].enabled must be a boolean`);
  }
  return {
    id: r.id,
    source: r.source as EntrySource | undefined,
    channel: r.channel as string | undefined,
    keywords: r.keywords as string[] | undefined,
    pattern: r.pattern as string | undefined,
    target: r.target,
    priority: r.priority,
    enabled: r.enabled,
  };
}

export function parseRuleSet(raw: unknown): WakeRuleSet {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('rule set is not an object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== 'number' || !Number.isFinite(obj.version)) {
    throw new Error('rule set version must be a finite number');
  }
  if (!Array.isArray(obj.rules)) {
    throw new Error('rule set rules must be an array');
  }
  const rules = obj.rules.map((r, i) => validateRule(r, i));
  const seen = new Set<string>();
  for (const r of rules) {
    if (seen.has(r.id)) {
      throw new Error(`duplicate rule id: ${r.id}`);
    }
    seen.add(r.id);
  }
  return { version: obj.version, rules };
}

export function loadRuleSet(path: string = DEFAULT_RULE_PATH): WakeRuleSet {
  const text = readFileSync(path, 'utf8');
  return parseRuleSet(JSON.parse(text) as unknown);
}

/* ------------------------------------------------------------------ */
/* service: 规则匹配                                                   */
/* ------------------------------------------------------------------ */

function ruleMatches(rule: WakeRule, event: EntryEvent): boolean {
  if (!rule.enabled) return false;
  if (rule.source !== undefined && rule.source !== event.source) return false;
  if (rule.channel !== undefined && rule.channel !== event.channel) return false;
  if (rule.keywords !== undefined) {
    for (const kw of rule.keywords) {
      if (!event.text.includes(kw)) return false;
    }
  }
  if (rule.pattern !== undefined) {
    const re = new RegExp(rule.pattern);
    if (!re.test(event.text)) return false;
  }
  return true;
}

export function decideWake(ruleSet: WakeRuleSet, event: EntryEvent): WakeDecision {
  let best: WakeRule | null = null;
  for (const rule of ruleSet.rules) {
    if (!ruleMatches(rule, event)) continue;
    if (best === null || rule.priority > best.priority) {
      best = rule;
    }
  }
  if (best === null) {
    return { wake: false, ruleId: null, target: null, priority: 0 };
  }
  return { wake: true, ruleId: best.id, target: best.target, priority: best.priority };
}

/* ------------------------------------------------------------------ */
/* handler: 入参校验 + 编排                                            */
/* ------------------------------------------------------------------ */

function validateEntryEvent(raw: unknown): EntryEvent {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('entry_event must be an object');
  }
  const e = raw as Record<string, unknown>;
  if (!isEntrySource(e.source)) {
    throw new Error('entry_event.source must be im|web|api');
  }
  if (typeof e.channel !== 'string' || e.channel.length === 0) {
    throw new Error('entry_event.channel must be a non-empty string');
  }
  if (typeof e.sender !== 'string' || e.sender.length === 0) {
    throw new Error('entry_event.sender must be a non-empty string');
  }
  if (typeof e.text !== 'string') {
    throw new Error('entry_event.text must be a string');
  }
  if (typeof e.ts !== 'number' || !Number.isFinite(e.ts)) {
    throw new Error('entry_event.ts must be a finite number');
  }
  return {
    source: e.source,
    channel: e.channel,
    sender: e.sender,
    text: e.text,
    ts: e.ts,
  };
}

/**
 * 处理入口：接收上游归一后的 entry_event，返回唤醒决策。
 * 幂等：同一 entry_event 多次调用结果一致（纯函数，无副作用）。
 */
export function handleWake(rawEvent: unknown, ruleSet?: WakeRuleSet): WakeResult {
  let event: EntryEvent;
  try {
    event = validateEntryEvent(rawEvent);
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: err instanceof Error ? err.message : 'invalid input',
    };
  }

  let rules: WakeRuleSet;
  if (ruleSet !== undefined) {
    try {
      rules = parseRuleSet(ruleSet);
    } catch (err) {
      return {
        ok: false,
        code: 'INVALID_RULE_SET',
        message: err instanceof Error ? err.message : 'invalid rule set',
      };
    }
  } else {
    try {
      rules = loadRuleSet();
    } catch (err) {
      return {
        ok: false,
        code: 'RULE_SET_NOT_FOUND',
        message: err instanceof Error ? err.message : 'rule set not found',
      };
    }
  }

  return { ok: true, decision: decideWake(rules, event) };
}
