/**
 * filter/scan.ts —— 存档消息事后扫描（T-Q4-content-filter）。
 *
 * 契约（以 filter/scan.test.ts 为准）：
 *  - 词库：`loadLexicon()` 读同目录 lexicon.json；`validateLexicon(raw)` 静态校验
 *  - 请求：`validateScanRequest(raw)` 归一化 limit=100 / offset=0，非法即抛 ScanError
 *  - 单条：`scanMessage(message, lexicon, scannedAt)` 返回告警（alertId 稳定，可幂等重扫）
 *  - 批量：`runScan({source, sink, lexicon?, now?}, rawQuery)` 先校验再取数，逐条 emit
 *
 * 纪律（01 设计 §9.4）：扫描结果只进告警通道，不改写群消息；命中后由上层走撤回/告警。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low'];

export interface LexiconGroup {
  id: string;
  /** 展示名（兼容旧字段 name） */
  label: string;
  name: string;
  severity: Severity;
  action: string;
  terms: string[];
}

export interface Lexicon {
  version: number;
  groups: LexiconGroup[];
}

/** 存档库里的原始消息（对内；不含投影后的展示字段） */
export interface ArchivedMessage {
  messageId: string;
  conversationId: string;
  senderId: string;
  text: string;
  /** ISO-8601 */
  createdAt: string;
}

export interface MessageSource {
  listArchivedMessages(query: ScanQuery): Promise<ArchivedMessage[]>;
}

export interface AlertSink {
  emit(alert: ScanAlert): Promise<void>;
}

export interface ScanAlert {
  /** 稳定 ID：同一 (messageId, groupId) 永远相同，便于去重与幂等 */
  alertId: string;
  messageId: string;
  conversationId: string;
  senderId: string;
  groupId: string;
  groupName: string;
  severity: Severity;
  action: string;
  matchedTerms: string[];
  excerpt: string;
  /** ISO-8601；只影响展示，不影响 alertId */
  scannedAt: string;
}

export interface ScanQuery {
  conversationId?: string;
  since?: string;
  until?: string;
  limit: number;
  offset: number;
}

export interface ScanResult {
  scanned: number;
  alerts: ScanAlert[];
}

export type ScanErrorCode = 'INVALID_QUERY' | 'LEXICON_INVALID' | 'SOURCE_FAILED' | 'SINK_FAILED';

export class ScanError extends Error {
  readonly code: ScanErrorCode;

  constructor(code: ScanErrorCode, message: string) {
    super(message);
    this.name = 'ScanError';
    this.code = code;
  }
}

export function isScanError<T>(v: T | ScanError): v is ScanError {
  return v instanceof ScanError;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const EXCERPT_RADIUS = 20;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 校验并归一化词库；结构不合法（空组、空词条、非法等级）一律抛 ScanError。 */
export function validateLexicon(raw: unknown): Lexicon {
  if (!isRecord(raw)) {
    throw new ScanError('LEXICON_INVALID', 'lexicon must be an object');
  }
  if (typeof raw.version !== 'number') {
    throw new ScanError('LEXICON_INVALID', 'lexicon.version must be a number');
  }
  if (!Array.isArray(raw.groups) || raw.groups.length === 0) {
    throw new ScanError('LEXICON_INVALID', 'lexicon.groups must be a non-empty array');
  }

  const groups: LexiconGroup[] = [];
  for (const item of raw.groups) {
    if (!isRecord(item)) {
      throw new ScanError('LEXICON_INVALID', 'lexicon group must be an object');
    }
    if (!isNonEmptyString(item.id)) {
      throw new ScanError('LEXICON_INVALID', 'lexicon group requires id');
    }
    const label = isNonEmptyString(item.label)
      ? item.label
      : isNonEmptyString(item.name)
        ? item.name
        : undefined;
    if (label === undefined) {
      throw new ScanError('LEXICON_INVALID', `group ${item.id} requires label`);
    }
    if (!isNonEmptyString(item.severity) || !(SEVERITIES as readonly string[]).includes(item.severity)) {
      throw new ScanError('LEXICON_INVALID', `group ${item.id} has invalid severity`);
    }
    if (!isNonEmptyString(item.action)) {
      throw new ScanError('LEXICON_INVALID', `group ${item.id} requires action`);
    }
    if (!Array.isArray(item.terms) || item.terms.length === 0) {
      throw new ScanError('LEXICON_INVALID', `group ${item.id} requires non-empty terms`);
    }
    const terms: string[] = [];
    for (const term of item.terms) {
      if (!isNonEmptyString(term)) {
        throw new ScanError('LEXICON_INVALID', `group ${item.id} has invalid term`);
      }
      terms.push(term.trim());
    }
    groups.push({
      id: item.id,
      label,
      name: label,
      severity: item.severity as Severity,
      action: item.action,
      terms,
    });
  }

  return { version: raw.version, groups };
}

/** 读取内置词库（filter/lexicon.json）。 */
export function loadLexicon(path?: string): Lexicon {
  const resolved = path ?? join(dirname(fileURLToPath(import.meta.url)), 'lexicon.json');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolved, 'utf8')) as unknown;
  } catch (error) {
    throw new ScanError(
      'LEXICON_INVALID',
      `failed to read lexicon: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validateLexicon(raw);
}

/** 归一化扫描请求：limit 默认 100（上限 500），offset 默认 0；时间区间须可解析且 since ≤ until。 */
export function validateScanRequest(raw: unknown): ScanQuery {
  const input = raw === undefined ? {} : raw;
  if (!isRecord(input)) {
    throw new ScanError('INVALID_QUERY', 'request must be an object');
  }

  const conversationId = input.conversationId;
  if (conversationId !== undefined && !isNonEmptyString(conversationId)) {
    throw new ScanError('INVALID_QUERY', 'conversationId must be a non-empty string');
  }

  const limitRaw = input.limit;
  const limit = limitRaw === undefined ? DEFAULT_LIMIT : limitRaw;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0 || limit > MAX_LIMIT) {
    throw new ScanError('INVALID_QUERY', `limit must be an integer in (0, ${MAX_LIMIT}]`);
  }

  const offsetRaw = input.offset;
  const offset = offsetRaw === undefined ? 0 : offsetRaw;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    throw new ScanError('INVALID_QUERY', 'offset must be a non-negative integer');
  }

  const since = input.since;
  const until = input.until;
  const parseTime = (value: unknown, field: string): number | undefined => {
    if (value === undefined) return undefined;
    if (!isNonEmptyString(value)) {
      throw new ScanError('INVALID_QUERY', `${field} must be an ISO date string`);
    }
    const t = Date.parse(value);
    if (Number.isNaN(t)) {
      throw new ScanError('INVALID_QUERY', `${field} must be an ISO date string`);
    }
    return t;
  };
  const sinceAt = parseTime(since, 'since');
  const untilAt = parseTime(until, 'until');
  if (sinceAt !== undefined && untilAt !== undefined && sinceAt > untilAt) {
    throw new ScanError('INVALID_QUERY', 'since must be earlier than or equal to until');
  }

  return {
    ...(isNonEmptyString(conversationId) ? { conversationId } : {}),
    ...(isNonEmptyString(since) ? { since } : {}),
    ...(isNonEmptyString(until) ? { until } : {}),
    limit,
    offset,
  };
}

function buildExcerpt(text: string, term: string): string {
  const idx = text.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) {
    return text.slice(0, EXCERPT_RADIUS * 2);
  }
  const start = Math.max(0, idx - EXCERPT_RADIUS);
  const end = Math.min(text.length, idx + term.length + EXCERPT_RADIUS);
  return text.slice(start, end);
}

/** 稳定告警 ID：只由业务键决定，与扫描时刻无关。 */
function alertIdOf(messageId: string, groupId: string): string {
  return `alert_${messageId}_${groupId}`;
}

/** 扫描单条消息：每个命中的词组产出一条告警（组内多词命中合并）。 */
export function scanMessage(
  message: ArchivedMessage,
  lexicon: Lexicon,
  scannedAt: string = new Date().toISOString(),
): ScanAlert[] {
  const text = typeof message.text === 'string' ? message.text : '';
  const lower = text.toLowerCase();
  const alerts: ScanAlert[] = [];

  for (const group of lexicon.groups) {
    const matched = group.terms.filter((term) => lower.includes(term.toLowerCase()));
    if (matched.length === 0) continue;
    alerts.push({
      alertId: alertIdOf(message.messageId, group.id),
      messageId: message.messageId,
      conversationId: message.conversationId,
      senderId: message.senderId,
      groupId: group.id,
      groupName: group.label,
      severity: group.severity,
      action: group.action,
      matchedTerms: matched,
      excerpt: buildExcerpt(text, matched[0] ?? ''),
      scannedAt,
    });
  }

  return alerts;
}

/** 兼容旧名：单条匹配。 */
export function matchMessage(message: ArchivedMessage, lexicon: Lexicon): ScanAlert[] {
  return scanMessage(message, lexicon);
}

export interface ScanDeps {
  source: MessageSource;
  sink: AlertSink;
  lexicon?: Lexicon;
  now?: () => Date;
}

/**
 * 批量扫描：先校验请求（不合法连数据源都不碰），再取数、逐条扫描并 emit。
 * 同一批数据重复扫描产出相同 alertId，上层据此去重。
 */
export async function runScan(deps: ScanDeps, rawQuery: unknown): Promise<ScanResult> {
  const query = validateScanRequest(rawQuery);
  const lexicon = deps.lexicon ?? loadLexicon();
  const scannedAt = (deps.now?.() ?? new Date()).toISOString();

  let messages: ArchivedMessage[];
  try {
    messages = await deps.source.listArchivedMessages(query);
  } catch (error) {
    throw new ScanError(
      'SOURCE_FAILED',
      `failed to load archived messages: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(messages)) {
    throw new ScanError('SOURCE_FAILED', 'message source returned non-array');
  }

  const alerts: ScanAlert[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const found = scanMessage(message as unknown as ArchivedMessage, lexicon, scannedAt);
    for (const alert of found) {
      alerts.push(alert);
      try {
        await deps.sink.emit(alert);
      } catch (error) {
        throw new ScanError(
          'SINK_FAILED',
          `failed to emit alert: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return { scanned: messages.length, alerts };
}
