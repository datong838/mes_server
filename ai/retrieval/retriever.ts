import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * T-I2-retrieval — 检索器（模块 TNET，域 ai）
 *
 * 职责：
 *  - 加载工具白名单（tool_whitelist.json）
 *  - 加载拒绝矩阵（deny_matrix.md 中的结构化规则）
 *  - 对一次检索请求做入参校验、工具授权判定、结果过滤与统一回执
 *
 * 分层（同文件内）：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务判定（白名单 / 拒绝矩阵 / 过滤）
 *  - repo:    读取本地静态资源（白名单、拒绝矩阵）
 */

/* ------------------------------------------------------------------ */
/* 类型定义                                                            */
/* ------------------------------------------------------------------ */

export type RetrievalErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TOOL_NOT_ALLOWED'
  | 'TOOL_DENIED'
  | 'RESOURCE_UNAVAILABLE';

export interface RetrievalError {
  code: RetrievalErrorCode;
  message: string;
}

export interface RetrievalRequest {
  /** 调用方标识（租户/服务名） */
  caller: string;
  /** 检索查询串 */
  query: string;
  /** 期望使用的工具名 */
  tool: string;
  /** 幂等键，重复提交返回同一回执 */
  requestId: string;
  /** 返回条数上限，默认 10，范围 1..100 */
  topK?: number;
  /** 可选过滤标签 */
  tags?: string[];
}

export interface RetrievalHit {
  id: string;
  score: number;
  snippet: string;
  tags: string[];
}

export interface RetrievalReceipt {
  requestId: string;
  caller: string;
  tool: string;
  query: string;
  hits: RetrievalHit[];
  total: number;
  /** 回执生成时间（ISO8601） */
  issuedAt: string;
}

export type RetrievalResult =
  | { ok: true; receipt: RetrievalReceipt }
  | { ok: false; error: RetrievalError };

export interface ToolWhitelistEntry {
  tool: string;
  /** 允许的调用方，"*" 表示任意 */
  callers: string[];
  /** 该工具允许返回的最大条数 */
  maxTopK: number;
  /** 该工具允许访问的标签域 */
  allowedTags: string[];
}

export interface ToolWhitelist {
  version: string;
  tools: ToolWhitelistEntry[];
}

export interface DenyRule {
  /** 规则 id */
  id: string;
  /** 匹配工具名（支持前缀通配，如 "admin.*"） */
  tool: string;
  /** 匹配调用方（"*" 表示任意） */
  caller: string;
  /** 拒绝原因 */
  reason: string;
}

export interface DenyMatrix {
  version: string;
  rules: DenyRule[];
}

export interface CorpusDoc {
  id: string;
  text: string;
  tags: string[];
}

export interface RetrieverDeps {
  /** 读取白名单文本 */
  readWhitelist?: () => string;
  /** 读取拒绝矩阵文本 */
  readDenyMatrix?: () => string;
  /** 语料库（检索数据源） */
  corpus?: CorpusDoc[];
  /** 时钟，便于测试 */
  now?: () => Date;
}

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

const DEFAULT_TOP_K = 10;
const MIN_TOP_K = 1;
const MAX_TOP_K = 100;

const HERE = dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------------ */
/* repo 层：静态资源读取                                                */
/* ------------------------------------------------------------------ */

export function readWhitelistFile(): string {
  return readFileSync(join(HERE, 'tool_whitelist.json'), 'utf8');
}

export function readDenyMatrixFile(): string {
  return readFileSync(join(HERE, 'deny_matrix.md'), 'utf8');
}

/* ------------------------------------------------------------------ */
/* 解析                                                                */
/* ------------------------------------------------------------------ */

export function parseWhitelist(raw: string): ToolWhitelist {
  const parsed: unknown = JSON.parse(raw);
  if (parsed == null || typeof parsed !== 'object') {
    throw new Error('whitelist: root must be an object');
  }
  const root = parsed as Record<string, unknown>;
  const version = root['version'];
  const tools = root['tools'];
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('whitelist: version must be a non-empty string');
  }
  if (!Array.isArray(tools)) {
    throw new Error('whitelist: tools must be an array');
  }
  const entries: ToolWhitelistEntry[] = tools.map((item: unknown, idx: number) => {
    if (item == null || typeof item !== 'object') {
      throw new Error(`whitelist: tools[${idx}] must be an object`);
    }
    const rec = item as Record<string, unknown>;
    const tool = rec['tool'];
    const callers = rec['callers'];
    const maxTopK = rec['maxTopK'];
    const allowedTags = rec['allowedTags'];
    if (typeof tool !== 'string' || tool.length === 0) {
      throw new Error(`whitelist: tools[${idx}].tool must be a non-empty string`);
    }
    if (!Array.isArray(callers) || callers.some((c: unknown) => typeof c !== 'string')) {
      throw new Error(`whitelist: tools[${idx}].callers must be string[]`);
    }
    if (typeof maxTopK !== 'number' || !Number.isInteger(maxTopK) || maxTopK < MIN_TOP_K) {
      throw new Error(`whitelist: tools[${idx}].maxTopK must be a positive integer`);
    }
    if (!Array.isArray(allowedTags) || allowedTags.some((t: unknown) => typeof t !== 'string')) {
      throw new Error(`whitelist: tools[${idx}].allowedTags must be string[]`);
    }
    return {
      tool,
      callers: callers as string[],
      maxTopK,
      allowedTags: allowedTags as string[],
    };
  });
  return { version, tools: entries };
}

/**
 * 从 deny_matrix.md 中解析结构化规则。
 * 约定：markdown 表格行形如
 *   | R1 | admin.* | * | 管理工具禁止外部调用 |
 * 表头与分隔行会被忽略。
 */
export function parseDenyMatrix(raw: string): DenyMatrix {
  const lines = raw.split(/\r?\n/);
  const rules: DenyRule[] = [];
  let version = 'unknown';
  for (const line of lines) {
    const trimmed = line.trim();
    const versionMatch = /^<!--\s*version:\s*([^\s]+)\s*-->$/.exec(trimmed);
    if (versionMatch !== null) {
      version = versionMatch[1] as string;
      continue;
    }
    if (!trimmed.startsWith('|')) {
      continue;
    }
    const cells = trimmed
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length !== 4) {
      continue;
    }
    const [id, tool, caller, reason] = cells as [string, string, string, string];
    if (id === 'id' || /^-+$/.test(id)) {
      continue;
    }
    if (id.length === 0 || tool.length === 0 || caller.length === 0) {
      continue;
    }
    rules.push({ id, tool, caller, reason });
  }
  return { version, rules };
}

/* ------------------------------------------------------------------ */
/* service 层：业务判定                                                 */
/* ------------------------------------------------------------------ */

function matchToolPattern(pattern: string, tool: string): boolean {
  if (pattern === '*') {
    return true;
  }
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1); // 保留末尾 '.'
    return tool.startsWith(prefix);
  }
  return pattern === tool;
}

function matchCaller(pattern: string, caller: string): boolean {
  return pattern === '*' || pattern === caller;
}

export function findDenyRule(matrix: DenyMatrix, tool: string, caller: string): DenyRule | undefined {
  return matrix.rules.find(
    (rule) => matchToolPattern(rule.tool, tool) && matchCaller(rule.caller, caller),
  );
}

export function findWhitelistEntry(
  whitelist: ToolWhitelist,
  tool: string,
  caller: string,
): ToolWhitelistEntry | undefined {
  return whitelist.tools.find(
    (entry) => entry.tool === tool && (entry.callers.includes('*') || entry.callers.includes(caller)),
  );
}

function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,，。;；]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function scoreDoc(doc: CorpusDoc, tokens: string[]): number {
  if (tokens.length === 0) {
    return 0;
  }
  const haystack = doc.text.toLowerCase();
  let matched = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) {
      matched += 1;
    }
  }
  return matched / tokens.length;
}

export function searchCorpus(
  corpus: CorpusDoc[],
  query: string,
  topK: number,
  allowedTags: string[],
  requestedTags: string[],
): RetrievalHit[] {
  const tokens = tokenize(query);
  const tagFilter = requestedTags.length > 0 ? requestedTags : allowedTags;
  const hits: RetrievalHit[] = [];
  for (const doc of corpus) {
    if (tagFilter.length > 0 && !doc.tags.some((t) => tagFilter.includes(t))) {
      continue;
    }
    const score = scoreDoc(doc, tokens);
    if (score <= 0) {
      continue;
    }
    hits.push({
      id: doc.id,
      score: Math.round(score * 1000) / 1000,
      snippet: doc.text.slice(0, 120),
      tags: doc.tags.slice(),
    });
  }
  hits.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
  return hits.slice(0, topK);
}

/* ------------------------------------------------------------------ */
/* handler 层：入参校验 + 编排 + 错误码                                 */
/* ------------------------------------------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): RetrievalError | null {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = input as Record<string, unknown>;
  if (!isNonEmptyString(body['caller'])) {
    return { code: 'INVALID_ARGUMENT', message: 'caller must be a non-empty string' };
  }
  if (!isNonEmptyString(body['query'])) {
    return { code: 'INVALID_ARGUMENT', message: 'query must be a non-empty string' };
  }
  if (!isNonEmptyString(body['tool'])) {
    return { code: 'INVALID_ARGUMENT', message: 'tool must be a non-empty string' };
  }
  if (!isNonEmptyString(body['requestId'])) {
    return { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string' };
  }
  const topK = body['topK'];
  if (topK !== undefined) {
    if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < MIN_TOP_K || topK > MAX_TOP_K) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `topK must be an integer in [${MIN_TOP_K}, ${MAX_TOP_K}]`,
      };
    }
  }
  const tags = body['tags'];
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.some((t: unknown) => typeof t !== 'string')) {
      return { code: 'INVALID_ARGUMENT', message: 'tags must be string[]' };
    }
  }
  return null;
}

function normalizeRequest(input: unknown): RetrievalRequest {
  const body = input as Record<string, unknown>;
  const topK = body['topK'];
  const tags = body['tags'];
  return {
    caller: body['caller'] as string,
    query: body['query'] as string,
    tool: body['tool'] as string,
    requestId: body['requestId'] as string,
    topK: typeof topK === 'number' ? topK : DEFAULT_TOP_K,
    tags: Array.isArray(tags) ? (tags as string[]).slice() : [],
  };
}

export interface Retriever {
  retrieve(input: unknown): RetrievalResult;
}

export function createRetriever(deps: RetrieverDeps = {}): Retriever {
  const readWhitelist = deps.readWhitelist ?? readWhitelistFile;
  const readDenyMatrix = deps.readDenyMatrix ?? readDenyMatrixFile;
  const corpus: CorpusDoc[] = deps.corpus ?? [];
  const now = deps.now ?? (() => new Date());

  let whitelist: ToolWhitelist | null = null;
  let denyMatrix: DenyMatrix | null = null;
  const receipts = new Map<string, RetrievalReceipt>();

  function loadWhitelist(): ToolWhitelist {
    if (whitelist === null) {
      whitelist = parseWhitelist(readWhitelist());
    }
    return whitelist;
  }

  function loadDenyMatrix(): DenyMatrix {
    if (denyMatrix === null) {
      denyMatrix = parseDenyMatrix(readDenyMatrix());
    }
    return denyMatrix;
  }

  function retrieve(input: unknown): RetrievalResult {
    const invalid = validateRequest(input);
    if (invalid !== null) {
      return { ok: false, error: invalid };
    }
    const req = normalizeRequest(input);

    // 幂等：同一 requestId 直接返回首次回执
    const cached = receipts.get(req.requestId);
    if (cached !== undefined) {
      return { ok: true, receipt: cached };
    }

    let wl: ToolWhitelist;
    let dm: DenyMatrix;
    try {
      wl = loadWhitelist();
      dm = loadDenyMatrix();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'failed to load retrieval resources';
      return { ok: false, error: { code: 'RESOURCE_UNAVAILABLE', message } };
    }

    const denyRule = findDenyRule(dm, req.tool, req.caller);
    if (denyRule !== undefined) {
      return {
        ok: false,
        error: { code: 'TOOL_DENIED', message: `tool denied by rule ${denyRule.id}: ${denyRule.reason}` },
      };
    }

    const entry = findWhitelistEntry(wl, req.tool, req.caller);
    if (entry === undefined) {
      return {
        ok: false,
        error: { code: 'TOOL_NOT_ALLOWED', message: `tool ${req.tool} is not allowed for caller ${req.caller}` },
      };
    }

    const requestedTopK = req.topK ?? DEFAULT_TOP_K;
    const effectiveTopK = Math.min(requestedTopK, entry.maxTopK);
    const hits = searchCorpus(corpus, req.query, effectiveTopK, entry.allowedTags, req.tags ?? []);

    const receipt: RetrievalReceipt = {
      requestId: req.requestId,
      caller: req.caller,
      tool: req.tool,
      query: req.query,
      hits,
      total: hits.length,
      issuedAt: now().toISOString(),
    };
    receipts.set(req.requestId, receipt);
    return { ok: true, receipt };
  }

  return { retrieve };
}

export const defaultRetriever: Retriever = createRetriever();
