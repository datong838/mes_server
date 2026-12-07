/**
 * archive/pump.ts —— 存档链路第一层的编排（01 设计 §9.2 ① + ②）。
 *
 * 一次 runArchivePull 对每个群做：
 *   1. 从「已存最大 SEQ」续拉（不从头全量重扫，见 §5.2 游标纪律）
 *   2. 分页拉取直到没有更多或达到页数上限
 *   3. 落库（按 tenant+group+seq 幂等，重复不计数）
 *   4. 落库后查一遍已有 SEQ，把中间缺口补拉一次（§9.2 ② 的轻量版）
 *
 * 端口化设计：拉取/存储都不绑定具体实现，测试用内存桩，生产用 PG 实现
 * （archive/store/sql.ts）。这里不 import pg，保证 module 可测、可单跑。
 */
import type { NormalizedMessage } from '../poll/messages.js';

export interface MessagePullPort {
  /** 拉取比 lastSeq 更新的消息（单页） */
  fetchRecent(
    groupId: string,
    lastSeq: number,
    count: number,
  ): Promise<{ messages: NormalizedMessage[]; lastSeq: number; hasMore: boolean }>;
}

export interface ArchiveWritePort {
  /** 该群已存的最大 SEQ；无数据返回 0 */
  maxSeq(tenantId: string, groupId: string): Promise<number>;
  /** 该群已有的全部 SEQ（升序），用于缺口检测 */
  listSeqs(tenantId: string, groupId: string): Promise<number[]>;
  /** 幂等写入；返回新增/重复条数 */
  insertMany(
    tenantId: string,
    messages: readonly NormalizedMessage[],
  ): Promise<{ inserted: number; duplicates: number }>;
}

export interface ArchivePullOptions {
  tenantId: string;
  groupIds: readonly string[];
  /** 每页条数，默认 50（上游上限 100） */
  pageSize?: number;
  /** 每个群单次最多翻几页，默认 5（防止一次任务打爆额度） */
  maxPagesPerGroup?: number;
  /** 每个群最多补几个缺口段，默认 3 */
  maxGapRepairs?: number;
}

export interface GroupPullResult {
  groupId: string;
  pulled: number;
  inserted: number;
  duplicates: number;
  /** 补拉修复的缺口段数 */
  repairedGaps: number;
  /** 补拉后仍缺的 SEQ 个数 */
  unresolved: number;
  lastSeq: number;
}

export interface ArchivePullSummary {
  tenantId: string;
  groups: GroupPullResult[];
  totalPulled: number;
  totalInserted: number;
}

export interface ArchivePullDeps {
  pull: MessagePullPort;
  store: ArchiveWritePort;
}

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_MAX_GAP_REPAIRS = 3;

/** 找出 [min..max] 之间缺失的连续段（每段 [from, to]）。 */
export function findGaps(seqs: readonly number[]): Array<{ from: number; to: number }> {
  if (seqs.length === 0) return [];
  const sorted = [...seqs].sort((a, b) => a - b);
  const gaps: Array<{ from: number; to: number }> = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    if (curr - prev > 1) {
      gaps.push({ from: prev + 1, to: curr - 1 });
    }
  }
  return gaps;
}

function requirePositiveInt(value: number | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

/**
 * 执行一次拉取（幂等：重复跑不会写重复数据，只会把新消息补进来）。
 */
export async function runArchivePull(
  deps: ArchivePullDeps,
  options: ArchivePullOptions,
): Promise<ArchivePullSummary> {
  if (typeof options.tenantId !== 'string' || options.tenantId.trim().length === 0) {
    throw new Error('tenantId is required');
  }
  if (!Array.isArray(options.groupIds) || options.groupIds.length === 0) {
    throw new Error('groupIds must be a non-empty array');
  }
  const pageSize = requirePositiveInt(options.pageSize, DEFAULT_PAGE_SIZE, 'pageSize');
  const maxPages = requirePositiveInt(options.maxPagesPerGroup, DEFAULT_MAX_PAGES, 'maxPagesPerGroup');
  const maxGapRepairs = requirePositiveInt(options.maxGapRepairs, DEFAULT_MAX_GAP_REPAIRS, 'maxGapRepairs');

  const groups: GroupPullResult[] = [];
  let totalPulled = 0;
  let totalInserted = 0;

  for (const groupId of options.groupIds) {
    if (typeof groupId !== 'string' || groupId.trim().length === 0) continue;

    let cursor = await deps.store.maxSeq(options.tenantId, groupId);
    let pulled = 0;
    let inserted = 0;
    let duplicates = 0;

    // ① 正向分页拉取
    for (let page = 0; page < maxPages; page += 1) {
      const res = await deps.pull.fetchRecent(groupId, cursor, pageSize);
      if (res.messages.length === 0) {
        cursor = Math.max(cursor, res.lastSeq);
        break;
      }
      pulled += res.messages.length;
      const write = await deps.store.insertMany(options.tenantId, res.messages);
      inserted += write.inserted;
      duplicates += write.duplicates;
      cursor = Math.max(cursor, res.lastSeq);
      if (!res.hasMore) break;
    }

    // ② 缺口补拉：落库后按已存 SEQ 找洞，逐段补
    const seqs = await deps.store.listSeqs(options.tenantId, groupId);
    const gaps = findGaps(seqs);
    let repairedGaps = 0;
    for (const gap of gaps.slice(0, maxGapRepairs)) {
      const size = Math.min(pageSize, gap.to - gap.from + 1);
      const res = await deps.pull.fetchRecent(groupId, gap.from - 1, size);
      const wanted = res.messages.filter((m) => m.seq >= gap.from && m.seq <= gap.to);
      if (wanted.length === 0) continue;
      const write = await deps.store.insertMany(options.tenantId, wanted);
      inserted += write.inserted;
      duplicates += write.duplicates;
      pulled += wanted.length;
      repairedGaps += 1;
    }

    const after = await deps.store.listSeqs(options.tenantId, groupId);
    const unresolved = findGaps(after).reduce((sum, gap) => sum + (gap.to - gap.from + 1), 0);

    groups.push({
      groupId,
      pulled,
      inserted,
      duplicates,
      repairedGaps,
      unresolved,
      lastSeq: after.length > 0 ? Math.max(...after) : cursor,
    });
    totalPulled += pulled;
    totalInserted += inserted;
  }

  return { tenantId: options.tenantId, groups, totalPulled, totalInserted };
}
