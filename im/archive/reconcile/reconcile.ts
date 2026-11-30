/**
 * Q4.seq-reconcile — 群组ID+SEQ 连续性校验与 REST 补拉
 *
 * 职责：
 *  1. 读取存储层已落库的 SEQ 集合，按 [fromSeq, toSeq] 计算缺口（SeqGap）。
 *  2. 对每个缺口按 maxBatchSize 切片，通过 REST 端口补拉，幂等落库。
 *  3. 补拉后重新校验，仍缺失的 SEQ 记入 unresolved。
 *  4. 以幂等键保护同一区间不被并发重复执行。
 */

export interface NormalizedMessage {
  /** 群组ID */
  groupId: string;
  /** 群内单调递增序号 */
  seq: number;
  /** 原始消息体（不透明，透传给存储层） */
  payload: unknown;
}

export interface SeqGap {
  groupId: string;
  from: number;
  to: number;
}

export interface ReconcileResult {
  groupId: string;
  /** 检测到的缺口 */
  gaps: SeqGap[];
  /** 通过 REST 补拉并落库的消息条数 */
  fetched: number;
  /** 补拉后仍缺失的 SEQ（REST 也无法补齐） */
  unresolved: number[];
}

export const ReconcileErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  EMPTY_RANGE: 'EMPTY_RANGE',
  IDEMPOTENT_CONFLICT: 'IDEMPOTENT_CONFLICT',
  REST_FAILED: 'REST_FAILED',
  STORE_FAILED: 'STORE_FAILED',
} as const;
export type ReconcileErrorCode =
  (typeof ReconcileErrorCode)[keyof typeof ReconcileErrorCode];

export class ReconcileError extends Error {
  readonly code: ReconcileErrorCode;
  readonly details?: unknown;

  constructor(code: ReconcileErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ReconcileError';
    this.code = code;
    this.details = details;
  }
}

export interface RestFetchPort {
  fetchRange(
    groupId: string,
    fromSeq: number,
    toSeq: number,
  ): Promise<NormalizedMessage[]>;
}

export interface ArchiveStorePort {
  /** 返回该群已落库的 SEQ 集合（升序） */
  listSeqs(groupId: string): Promise<number[]>;
  /** 幂等落库：已存在的 (groupId, seq) 不重复写入，返回新增条数 */
  upsertMany(messages: NormalizedMessage[]): Promise<number>;
}

export interface IdempotencyPort {
  /** 尝试占用幂等键；已占用返回 false */
  acquire(key: string): Promise<boolean>;
  /** 释放幂等键（失败时回滚，允许重试） */
  release(key: string): Promise<void>;
}

export interface ReconcileDeps {
  rest: RestFetchPort;
  store: ArchiveStorePort;
  idempotency: IdempotencyPort;
  /** 单次 REST 补拉最大区间长度，默认 200 */
  maxBatchSize?: number;
  /** 重试次数，默认 2 */
  retries?: number;
  /** 重试退避基数（毫秒），默认 20 */
  backoffMs?: number;
}

export interface ReconcileInput {
  groupId: string;
  /** 期望的连续区间起点（含），默认取已落库最小 SEQ */
  fromSeq?: number;
  /** 期望的连续区间终点（含），默认取已落库最大 SEQ */
  toSeq?: number;
  /** 幂等键，缺省由 groupId+区间 派生 */
  requestId?: string;
}

const DEFAULT_MAX_BATCH_SIZE = 200;
const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 20;

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/**
 * 入参校验。返回规范化后的输入（groupId 必填、区间为整数、requestId 可选）。
 * 校验失败抛 ReconcileError(INVALID_INPUT)。
 */
export function validateInput(
  input: ReconcileInput,
): Required<Pick<ReconcileInput, 'groupId'>> & ReconcileInput {
  if (input == null || typeof input !== 'object') {
    throw new ReconcileError(
      ReconcileErrorCode.INVALID_INPUT,
      'input must be an object',
    );
  }
  const groupId = input.groupId;
  if (typeof groupId !== 'string' || groupId.trim().length === 0) {
    throw new ReconcileError(
      ReconcileErrorCode.INVALID_INPUT,
      'groupId must be a non-empty string',
    );
  }
  if (input.fromSeq !== undefined && !isNonNegativeInt(input.fromSeq)) {
    throw new ReconcileError(
      ReconcileErrorCode.INVALID_INPUT,
      'fromSeq must be a non-negative integer',
    );
  }
  if (input.toSeq !== undefined && !isNonNegativeInt(input.toSeq)) {
    throw new ReconcileError(
      ReconcileErrorCode.INVALID_INPUT,
      'toSeq must be a non-negative integer',
    );
  }
  if (
    input.fromSeq !== undefined &&
    input.toSeq !== undefined &&
    input.fromSeq > input.toSeq
  ) {
    throw new ReconcileError(
      ReconcileErrorCode.INVALID_INPUT,
      'fromSeq must be <= toSeq',
    );
  }
  if (
    input.requestId !== undefined &&
    (typeof input.requestId !== 'string' || input.requestId.trim().length === 0)
  ) {
    throw new ReconcileError(
      ReconcileErrorCode.INVALID_INPUT,
      'requestId must be a non-empty string when provided',
    );
  }
  const normalized: Required<Pick<ReconcileInput, 'groupId'>> & ReconcileInput = {
    groupId: groupId.trim(),
  };
  if (input.fromSeq !== undefined) {
    normalized.fromSeq = input.fromSeq;
  }
  if (input.toSeq !== undefined) {
    normalized.toSeq = input.toSeq;
  }
  if (input.requestId !== undefined) {
    normalized.requestId = input.requestId.trim();
  }
  return normalized;
}

/**
 * 计算 [fromSeq, toSeq] 区间内缺失的连续段。
 * presentSeqs 可乱序、可含区间外元素；结果按升序、段内连续。
 */
export function computeGaps(
  groupId: string,
  presentSeqs: readonly number[],
  fromSeq: number,
  toSeq: number,
): SeqGap[] {
  if (fromSeq > toSeq) {
    return [];
  }
  const present = new Set<number>();
  for (const seq of presentSeqs) {
    if (isNonNegativeInt(seq) && seq >= fromSeq && seq <= toSeq) {
      present.add(seq);
    }
  }
  const gaps: SeqGap[] = [];
  let gapStart: number | null = null;
  for (let seq = fromSeq; seq <= toSeq; seq += 1) {
    if (present.has(seq)) {
      if (gapStart !== null) {
        gaps.push({ groupId, from: gapStart, to: seq - 1 });
        gapStart = null;
      }
    } else if (gapStart === null) {
      gapStart = seq;
    }
  }
  if (gapStart !== null) {
    gaps.push({ groupId, from: gapStart, to: toSeq });
  }
  return gaps;
}

function deriveRequestId(
  groupId: string,
  fromSeq: number,
  toSeq: number,
): string {
  return `seq-reconcile:${groupId}:${fromSeq}-${toSeq}`;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function fetchWithRetry(
  deps: ReconcileDeps,
  groupId: string,
  fromSeq: number,
  toSeq: number,
  retries: number,
  backoffMs: number,
): Promise<NormalizedMessage[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const batch = await deps.rest.fetchRange(groupId, fromSeq, toSeq);
      if (!Array.isArray(batch)) {
        throw new ReconcileError(
          ReconcileErrorCode.REST_FAILED,
          'rest.fetchRange must return an array',
        );
      }
      return batch;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(backoffMs * (attempt + 1));
      }
    }
  }
  throw new ReconcileError(
    ReconcileErrorCode.REST_FAILED,
    `rest.fetchRange failed for ${groupId} [${fromSeq},${toSeq}]`,
    lastError,
  );
}

function sanitizeBatch(
  groupId: string,
  fromSeq: number,
  toSeq: number,
  batch: readonly NormalizedMessage[],
): NormalizedMessage[] {
  const seen = new Set<number>();
  const out: NormalizedMessage[] = [];
  for (const msg of batch) {
    if (msg == null || typeof msg !== 'object') {
      continue;
    }
    if (msg.groupId !== groupId) {
      continue;
    }
    if (!isNonNegativeInt(msg.seq)) {
      continue;
    }
    if (msg.seq < fromSeq || msg.seq > toSeq) {
      continue;
    }
    if (seen.has(msg.seq)) {
      continue;
    }
    seen.add(msg.seq);
    out.push({ groupId: msg.groupId, seq: msg.seq, payload: msg.payload });
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

/**
 * 主流程：连续性校验 + REST 补拉 + 幂等落库。
 */
export async function reconcile(
  deps: ReconcileDeps,
  rawInput: ReconcileInput,
): Promise<ReconcileResult> {
  const input = validateInput(rawInput);
  const groupId = input.groupId;

  const maxBatchSize =
    deps.maxBatchSize !== undefined && isPositiveInt(deps.maxBatchSize)
      ? deps.maxBatchSize
      : DEFAULT_MAX_BATCH_SIZE;
  const retries =
    deps.retries !== undefined && isNonNegativeInt(deps.retries)
      ? deps.retries
      : DEFAULT_RETRIES;
  const backoffMs =
    deps.backoffMs !== undefined && isNonNegativeInt(deps.backoffMs)
      ? deps.backoffMs
      : DEFAULT_BACKOFF_MS;

  const existing = await deps.store.listSeqs(groupId);
  const existingSeqs = Array.isArray(existing) ? existing : [];

  let fromSeq: number;
  let toSeq: number;
  if (input.fromSeq !== undefined) {
    fromSeq = input.fromSeq;
  } else if (existingSeqs.length > 0) {
    fromSeq = Math.min(...existingSeqs);
  } else {
    fromSeq = 0;
  }
  if (input.toSeq !== undefined) {
    toSeq = input.toSeq;
  } else if (existingSeqs.length > 0) {
    toSeq = Math.max(...existingSeqs);
  } else {
    toSeq = fromSeq;
  }

  if (fromSeq > toSeq) {
    throw new ReconcileError(
      ReconcileErrorCode.EMPTY_RANGE,
      `empty range: fromSeq=${fromSeq} > toSeq=${toSeq}`,
    );
  }

  const requestId =
    input.requestId !== undefined
      ? input.requestId
      : deriveRequestId(groupId, fromSeq, toSeq);

  const acquired = await deps.idempotency.acquire(requestId);
  if (!acquired) {
    throw new ReconcileError(
      ReconcileErrorCode.IDEMPOTENT_CONFLICT,
      `reconcile already in progress for key ${requestId}`,
      { requestId },
    );
  }

  try {
    const gaps = computeGaps(groupId, existingSeqs, fromSeq, toSeq);
    let fetched = 0;

    for (const gap of gaps) {
      let cursor = gap.from;
      while (cursor <= gap.to) {
        const batchEnd = Math.min(cursor + maxBatchSize - 1, gap.to);
        const batch = await fetchWithRetry(
          deps,
          groupId,
          cursor,
          batchEnd,
          retries,
          backoffMs,
        );
        const sanitized = sanitizeBatch(groupId, cursor, batchEnd, batch);
        if (sanitized.length > 0) {
          const inserted = await deps.store.upsertMany(sanitized);
          if (typeof inserted !== 'number' || !Number.isFinite(inserted)) {
            throw new ReconcileError(
              ReconcileErrorCode.STORE_FAILED,
              'store.upsertMany must return a finite number',
            );
          }
          fetched += inserted;
        }
        cursor = batchEnd + 1;
      }
    }

    const afterSeqs = await deps.store.listSeqs(groupId);
    const afterList = Array.isArray(afterSeqs) ? afterSeqs : [];
    const remainingGaps = computeGaps(groupId, afterList, fromSeq, toSeq);
    const unresolved: number[] = [];
    for (const gap of remainingGaps) {
      for (let seq = gap.from; seq <= gap.to; seq += 1) {
        unresolved.push(seq);
      }
    }

    return {
      groupId,
      gaps,
      fetched,
      unresolved,
    };
  } catch (err) {
    await deps.idempotency.release(requestId);
    throw err;
  }
}

export class InMemoryIdempotency implements IdempotencyPort {
  private readonly keys = new Set<string>();

  async acquire(key: string): Promise<boolean> {
    if (this.keys.has(key)) {
      return false;
    }
    this.keys.add(key);
    return true;
  }

  async release(key: string): Promise<void> {
    this.keys.delete(key);
  }
}
