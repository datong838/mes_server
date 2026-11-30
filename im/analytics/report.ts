import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

/**
 * Q4.archive-analytics —— 存档分析报表
 *
 * 产出 4 类指标：
 *  1. 质检抽检（qualityInspection）
 *  2. 助理命中率（assistantHitRate）
 *  3. 确认卡响应时长（confirmCardLatency）
 *  4. 异常词告警（anomalyWordAlerts）
 *
 * 数据来源：
 *  - 存档消息：cloud/im/archive/reconcile/reconcile.ts 产出的完整连续存档
 *  - 高危词库：cloud/im/filter/lexicon.json + scan.ts 的事后扫描告警
 *
 * 合规：未授权（consent 缺失）的会话不纳入存档，也不进入任何指标统计。
 */

export type ConsentState = 'granted' | 'denied' | 'unknown';

export interface ArchiveMessage {
  messageId: string;
  conversationId: string;
  senderId: string;
  /** ISO-8601 时间戳 */
  sentAt: string;
  /** 消息正文 */
  text: string;
  /** 是否为助理（bot）消息 */
  fromAssistant?: boolean;
  /** 该会话的授权状态；未授权不纳入存档 */
  consent?: ConsentState;
}

export interface QualityInspectionSample {
  messageId: string;
  conversationId: string;
  /** 抽检结论 */
  verdict: 'pass' | 'fail';
  /** 抽检人 */
  inspectorId: string;
}

export interface AssistantTurn {
  conversationId: string;
  /** 用户提问消息 id */
  questionMessageId: string;
  /** 助理是否命中（给出有效回答） */
  hit: boolean;
}

export interface ConfirmCardEvent {
  cardId: string;
  conversationId: string;
  /** 卡片下发时间 ISO-8601 */
  issuedAt: string;
  /** 用户响应时间 ISO-8601；未响应为 null */
  respondedAt: string | null;
}

export interface AnomalyScanHit {
  messageId: string;
  conversationId: string;
  /** 命中的高危词 */
  term: string;
  /** 告警级别 */
  severity: 'low' | 'medium' | 'high';
}

export interface AnalyticsInput {
  messages: ArchiveMessage[];
  inspections: QualityInspectionSample[];
  assistantTurns: AssistantTurn[];
  confirmCards: ConfirmCardEvent[];
  anomalyHits: AnomalyScanHit[];
}

export interface QualityInspectionMetric {
  sampled: number;
  passed: number;
  failed: number;
  /** 通过率，0..1；无样本时为 0 */
  passRate: number;
}

export interface AssistantHitRateMetric {
  totalTurns: number;
  hits: number;
  /** 命中率，0..1；无轮次时为 0 */
  hitRate: number;
}

export interface ConfirmCardLatencyMetric {
  totalCards: number;
  respondedCards: number;
  /** 平均响应时长（毫秒）；无响应时为 0 */
  avgLatencyMs: number;
  /** 最大响应时长（毫秒）；无响应时为 0 */
  maxLatencyMs: number;
}

export interface AnomalyWordAlertMetric {
  totalAlerts: number;
  bySeverity: { low: number; medium: number; high: number };
  /** 命中最多的词及次数（按次数降序，最多 10 条） */
  topTerms: Array<{ term: string; count: number }>;
}

export interface AnalyticsReport {
  reportId: string;
  generatedAt: string;
  /** 纳入统计的会话数（仅授权会话） */
  includedConversations: number;
  /** 因未授权被排除的消息数 */
  excludedUnauthorizedMessages: number;
  qualityInspection: QualityInspectionMetric;
  assistantHitRate: AssistantHitRateMetric;
  confirmCardLatency: ConfirmCardLatencyMetric;
  anomalyWordAlerts: AnomalyWordAlertMetric;
}

export type AnalyticsErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_TIMESTAMP'
  | 'DUPLICATE_REPORT';

export interface AnalyticsError {
  code: AnalyticsErrorCode;
  message: string;
}

export function isAnalyticsError<T>(v: T | AnalyticsError): v is AnalyticsError {
  if (v == null || typeof v !== 'object') return false;
  const maybe = v as { code?: unknown; message?: unknown };
  return typeof maybe.code === 'string' && typeof maybe.message === 'string';
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isObjectLike(v: unknown): v is object {
  return v != null && typeof v === 'object';
}

function parseTimestamp(iso: string): number | null {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** 仅授权会话纳入统计 */
function isConsented(msg: ArchiveMessage): boolean {
  return msg.consent === 'granted';
}

export interface AnalyticsDeps {
  newId?: () => string;
  now?: () => Date;
}

export interface AnalyticsService {
  generate(input: AnalyticsInput): AnalyticsReport | AnalyticsError;
}

export function createAnalyticsService(deps: AnalyticsDeps = {}): AnalyticsService {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());
  const issued = new Set<string>();

  function validate(input: AnalyticsInput): AnalyticsError | null {
    if (!isObjectLike(input)) {
      return { code: 'INVALID_INPUT', message: 'input must be an object' };
    }
    const arrays: Array<[string, unknown]> = [
      ['messages', input.messages],
      ['inspections', input.inspections],
      ['assistantTurns', input.assistantTurns],
      ['confirmCards', input.confirmCards],
      ['anomalyHits', input.anomalyHits],
    ];
    for (const [name, value] of arrays) {
      if (!Array.isArray(value)) {
        return { code: 'INVALID_INPUT', message: `${name} must be an array` };
      }
    }
    for (const msg of input.messages) {
      if (!isObjectLike(msg) || !isNonEmptyString(msg.messageId) || !isNonEmptyString(msg.conversationId)) {
        return { code: 'INVALID_INPUT', message: 'message requires messageId and conversationId' };
      }
      if (parseTimestamp(msg.sentAt) === null) {
        return { code: 'INVALID_TIMESTAMP', message: `invalid sentAt for message ${msg.messageId}` };
      }
    }
    for (const card of input.confirmCards) {
      if (!isObjectLike(card) || !isNonEmptyString(card.cardId)) {
        return { code: 'INVALID_INPUT', message: 'confirm card requires cardId' };
      }
      if (parseTimestamp(card.issuedAt) === null) {
        return { code: 'INVALID_TIMESTAMP', message: `invalid issuedAt for card ${card.cardId}` };
      }
      if (card.respondedAt !== null && parseTimestamp(card.respondedAt) === null) {
        return { code: 'INVALID_TIMESTAMP', message: `invalid respondedAt for card ${card.cardId}` };
      }
    }
    return null;
  }

  function computeQualityInspection(
    inspections: QualityInspectionSample[],
    allowed: Set<string>,
  ): QualityInspectionMetric {
    let sampled = 0;
    let passed = 0;
    let failed = 0;
    for (const item of inspections) {
      if (!allowed.has(item.conversationId)) continue;
      sampled += 1;
      if (item.verdict === 'pass') passed += 1;
      else failed += 1;
    }
    const passRate = sampled === 0 ? 0 : passed / sampled;
    return { sampled, passed, failed, passRate };
  }

  function computeAssistantHitRate(
    turns: AssistantTurn[],
    allowed: Set<string>,
  ): AssistantHitRateMetric {
    let totalTurns = 0;
    let hits = 0;
    for (const turn of turns) {
      if (!allowed.has(turn.conversationId)) continue;
      totalTurns += 1;
      if (turn.hit) hits += 1;
    }
    const hitRate = totalTurns === 0 ? 0 : hits / totalTurns;
    return { totalTurns, hits, hitRate };
  }

  function computeConfirmCardLatency(
    cards: ConfirmCardEvent[],
    allowed: Set<string>,
  ): ConfirmCardLatencyMetric {
    let totalCards = 0;
    let respondedCards = 0;
    let sum = 0;
    let max = 0;
    for (const card of cards) {
      if (!allowed.has(card.conversationId)) continue;
      totalCards += 1;
      if (card.respondedAt === null) continue;
      const issuedAt = parseTimestamp(card.issuedAt);
      const respondedAt = parseTimestamp(card.respondedAt);
      if (issuedAt === null || respondedAt === null) continue;
      const latency = respondedAt - issuedAt;
      if (latency < 0) continue;
      respondedCards += 1;
      sum += latency;
      if (latency > max) max = latency;
    }
    const avgLatencyMs = respondedCards === 0 ? 0 : sum / respondedCards;
    return { totalCards, respondedCards, avgLatencyMs, maxLatencyMs: max };
  }

  function computeAnomalyWordAlerts(
    hits: AnomalyScanHit[],
    allowed: Set<string>,
  ): AnomalyWordAlertMetric {
    const bySeverity = { low: 0, medium: 0, high: 0 };
    const termCounts = new Map<string, number>();
    let totalAlerts = 0;
    for (const hit of hits) {
      if (!allowed.has(hit.conversationId)) continue;
      totalAlerts += 1;
      if (hit.severity === 'low') bySeverity.low += 1;
      else if (hit.severity === 'medium') bySeverity.medium += 1;
      else bySeverity.high += 1;
      termCounts.set(hit.term, (termCounts.get(hit.term) ?? 0) + 1);
    }
    const topTerms = Array.from(termCounts.entries())
      .map(([term, count]) => ({ term, count }))
      .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
      .slice(0, 10);
    return { totalAlerts, bySeverity, topTerms };
  }

  function generate(input: AnalyticsInput): AnalyticsReport | AnalyticsError {
    const invalid = validate(input);
    if (invalid !== null) return invalid;

    const allowed = new Set<string>();
    let excludedUnauthorizedMessages = 0;
    for (const msg of input.messages) {
      if (isConsented(msg)) {
        allowed.add(msg.conversationId);
      } else {
        excludedUnauthorizedMessages += 1;
      }
    }

    const reportId = newId();
    if (issued.has(reportId)) {
      return { code: 'DUPLICATE_REPORT', message: `report ${reportId} already generated` };
    }
    issued.add(reportId);

    return {
      reportId,
      generatedAt: now().toISOString(),
      includedConversations: allowed.size,
      excludedUnauthorizedMessages,
      qualityInspection: computeQualityInspection(input.inspections, allowed),
      assistantHitRate: computeAssistantHitRate(input.assistantTurns, allowed),
      confirmCardLatency: computeConfirmCardLatency(input.confirmCards, allowed),
      anomalyWordAlerts: computeAnomalyWordAlerts(input.anomalyHits, allowed),
    };
  }

  return { generate };
}

/** 从磁盘读取高危词库（cloud/im/filter/lexicon.json），供异常词告警统计使用 */
export async function loadLexicon(path: string): Promise<string[]> {
  const raw = await readFile(path, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('lexicon must be a JSON array of terms');
  }
  const terms: string[] = [];
  for (const item of parsed) {
    if (typeof item === 'string' && item.length > 0) terms.push(item);
  }
  return terms;
}
