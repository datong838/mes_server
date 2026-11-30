/**
 * I-OBSV: 唤醒候选评估。
 *
 * 依赖 T-Q3-wake-rules 的三条唤醒规则（@ / 指令词 / 任务话题），
 * 默认静默旁听；只有命中规则且未被免打扰配置抑制时，才产出候选。
 *
 * 本模块不直接 import wake-rules 的实现，而是通过注入的规则判定函数解耦，
 * 便于单测与后续替换。
 */

import { ObserverBuffer, ObserverBufferError, type ObservedMessage } from './buffer.js';

export type WakeReason = 'mention' | 'command' | 'task-topic';

export interface WakeRules {
  /** 是否 @ 了机器人 */
  readonly mention: boolean;
  /** 是否命中指令词 */
  readonly command: boolean;
  /** 是否属于任务话题 */
  readonly taskTopic: boolean;
}

export interface CandidateOptions {
  /** 免打扰配置：命中的会话 id 集合 */
  readonly mutedConversationIds?: readonly string[];
  /** 免打扰时间段（毫秒时间戳，闭区间），可选 */
  readonly quietHours?: { readonly fromAt: number; readonly toAt: number };
  /** 同一会话内去重窗口（毫秒），默认 0 表示不去重 */
  readonly dedupeWindowMs?: number;
}

export interface WakeCandidate {
  readonly conversationId: string;
  readonly messageSeq: number;
  readonly reasons: readonly WakeReason[];
  readonly at: number;
}

export class CandidateError extends Error {
  constructor(
    readonly code:
      | 'E_INVALID_RULES'
      | 'E_INVALID_OPTIONS'
      | 'E_INVALID_MESSAGE'
      | 'E_DUPLICATE_CANDIDATE',
    message: string,
  ) {
    super(message);
    this.name = 'CandidateError';
  }
}

function validateRules(rules: WakeRules): void {
  if (rules === null || typeof rules !== 'object') {
    throw new CandidateError('E_INVALID_RULES', 'rules must be an object');
  }
  if (typeof rules.mention !== 'boolean') {
    throw new CandidateError('E_INVALID_RULES', 'rules.mention must be a boolean');
  }
  if (typeof rules.command !== 'boolean') {
    throw new CandidateError('E_INVALID_RULES', 'rules.command must be a boolean');
  }
  if (typeof rules.taskTopic !== 'boolean') {
    throw new CandidateError('E_INVALID_RULES', 'rules.taskTopic must be a boolean');
  }
}

function validateOptions(options: CandidateOptions): void {
  if (options === null || typeof options !== 'object') {
    throw new CandidateError('E_INVALID_OPTIONS', 'options must be an object');
  }
  if (options.mutedConversationIds !== undefined) {
    if (!Array.isArray(options.mutedConversationIds)) {
      throw new CandidateError('E_INVALID_OPTIONS', 'mutedConversationIds must be an array');
    }
    for (const id of options.mutedConversationIds) {
      if (typeof id !== 'string' || id.length === 0) {
        throw new CandidateError('E_INVALID_OPTIONS', 'mutedConversationIds entries must be non-empty strings');
      }
    }
  }
  if (options.quietHours !== undefined) {
    const { fromAt, toAt } = options.quietHours;
    if (!Number.isFinite(fromAt) || !Number.isFinite(toAt) || fromAt > toAt) {
      throw new CandidateError('E_INVALID_OPTIONS', 'quietHours must satisfy finite fromAt <= toAt');
    }
  }
  if (options.dedupeWindowMs !== undefined) {
    if (!Number.isFinite(options.dedupeWindowMs) || options.dedupeWindowMs < 0) {
      throw new CandidateError('E_INVALID_OPTIONS', 'dedupeWindowMs must be a non-negative finite number');
    }
  }
}

function collectReasons(message: ObservedMessage, rules: WakeRules): WakeReason[] {
  const reasons: WakeReason[] = [];
  if (rules.mention && message.mentionsBot) {
    reasons.push('mention');
  }
  if (rules.command && message.isCommand) {
    reasons.push('command');
  }
  if (rules.taskTopic && message.isTaskTopic) {
    reasons.push('task-topic');
  }
  return reasons;
}

function isMuted(message: ObservedMessage, options: CandidateOptions): boolean {
  const muted = options.mutedConversationIds ?? [];
  if (muted.includes(message.conversationId)) {
    return true;
  }
  const quiet = options.quietHours;
  if (quiet !== undefined && message.at >= quiet.fromAt && message.at <= quiet.toAt) {
    return true;
  }
  return false;
}

/**
 * 从缓冲中评估唤醒候选。
 *
 * - 默认静默旁听：无命中规则则不产出候选。
 * - 免打扰会话 / 免打扰时间段内一律抑制。
 * - 同一会话在 dedupeWindowMs 内只保留最早一条候选（幂等去重）。
 */
export function evaluateCandidates(
  buffer: ObserverBuffer,
  rules: WakeRules,
  options: CandidateOptions = {},
): WakeCandidate[] {
  validateRules(rules);
  validateOptions(options);

  const dedupeWindowMs = options.dedupeWindowMs ?? 0;
  const lastEmittedAt = new Map<string, number>();
  const out: WakeCandidate[] = [];

  for (const message of buffer.snapshot()) {
    if (isMuted(message, options)) {
      continue;
    }
    const reasons = collectReasons(message, rules);
    if (reasons.length === 0) {
      continue;
    }
    if (dedupeWindowMs > 0) {
      const prev = lastEmittedAt.get(message.conversationId);
      if (prev !== undefined && message.at - prev < dedupeWindowMs) {
        continue;
      }
    }
    lastEmittedAt.set(message.conversationId, message.at);
    out.push(
      Object.freeze({
        conversationId: message.conversationId,
        messageSeq: message.seq,
        reasons: Object.freeze(reasons.slice()),
        at: message.at,
      }),
    );
  }

  return out;
}

/**
 * 幂等提交：把候选写入外部 sink 前做去重校验。
 * 若同一 (conversationId, messageSeq) 已提交过，抛出 E_DUPLICATE_CANDIDATE。
 */
export class CandidateSink {
  private readonly submitted = new Set<string>();

  private static key(candidate: WakeCandidate): string {
    return `${candidate.conversationId}#${candidate.messageSeq}`;
  }

  submit(candidate: WakeCandidate): void {
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      typeof candidate.conversationId !== 'string' ||
      candidate.conversationId.length === 0 ||
      !Number.isInteger(candidate.messageSeq) ||
      candidate.messageSeq <= 0
    ) {
      throw new CandidateError('E_INVALID_MESSAGE', 'candidate must have conversationId and positive messageSeq');
    }
    const key = CandidateSink.key(candidate);
    if (this.submitted.has(key)) {
      throw new CandidateError('E_DUPLICATE_CANDIDATE', `candidate ${key} already submitted`);
    }
    this.submitted.add(key);
  }

  has(candidate: WakeCandidate): boolean {
    return this.submitted.has(CandidateSink.key(candidate));
  }

  size(): number {
    return this.submitted.size;
  }
}

/** 便捷入口：把 buffer 错误统一转成 CandidateError，便于上层处理。 */
export function safeEvaluateCandidates(
  buffer: ObserverBuffer,
  rules: WakeRules,
  options: CandidateOptions = {},
): WakeCandidate[] {
  try {
    return evaluateCandidates(buffer, rules, options);
  } catch (err) {
    if (err instanceof ObserverBufferError) {
      throw new CandidateError('E_INVALID_MESSAGE', err.message);
    }
    throw err;
  }
}
