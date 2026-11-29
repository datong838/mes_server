/**
 * rule-drafts.page.ts —— M4-2 第二页：规则草稿（列表 + 创建）。
 *
 * 前端：`client.get('/api/tnet/page/ruleDrafts', {page,pageSize})`
 *       `client.post('/api/tnet/page/ruleDrafts', {ruleKey,title,expression}, {'Idempotency-Key': key})`
 * 同一路径两种方法 —— 这正是 REST 语义映射必须按 `kind` 分派、并由请求期 405 兜底的原因。
 *
 * 数据 kind = `ruleDraft`；创建走 insert（同 key 重复 → 幂等回放，不重复插入）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_RULE_DRAFT = 'ruleDraft';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const RULE_DRAFTS_PAGES: PageRouteDef[] = [
  { path: 'page/ruleDrafts', method: 'GET', kind: 'query' },
  { path: 'page/ruleDrafts', method: 'POST', kind: 'command' },
];

interface RuleDraftDoc {
  id: string;
  ruleKey: string;
  title: string;
  expression: string;
  status: 'DRAFT' | 'PENDING_REVIEW' | 'PUBLISHED' | 'ARCHIVED';
  version: number;
  updatedAt: string;
}

export function createRuleDraftsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const store = (): ReturnType<typeof storeOf> => storeOf(pool);

  // 注意：同路径的 GET/POST 在 map 里用 `METHOD path` 区分由 server 决定，
  // 这里按方法分别注册成两个 key，index 装配时展开。
  routes.set('GET page/ruleDrafts', async (input) => {
    const { query } = asPageInput(input);
    const page = num(query?.page, 1);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    return readList<RuleDraftDoc>({
      pool, kind: KIND_RULE_DRAFT, filters: [], page, pageSize, withPaging: false,
    });
  });

  routes.set('POST page/ruleDrafts', async (input) => {
    const { body, headers } = asPageInput(input);
    const b = (body ?? {}) as Partial<Record<'ruleKey' | 'title' | 'expression', unknown>>;
    const ruleKey = str(b.ruleKey);
    const title = str(b.title);
    const expression = str(b.expression);
    if (ruleKey === undefined) throw pageFail('E_RULE_KEY_REQUIRED', 'ruleKey 不能为空');
    if (title === undefined) throw pageFail('E_TITLE_REQUIRED', 'title 不能为空');
    if (expression === undefined) throw pageFail('E_EXPRESSION_REQUIRED', 'expression 不能为空');

    // 幂等键优先取 header（前端就是放 header 的），缺失则用 ruleKey 兜底
    const idemKey = str(headers?.['idempotency-key']) ?? ruleKey;
    const s = store();

    const idem = await s.get<{ response: RuleDraftDoc }>('idempotency:page.ruleDrafts.create', idemKey);
    if (idem !== undefined) return { ...idem.doc.response, replayed: true };

    const existing = await s.get<RuleDraftDoc>(KIND_RULE_DRAFT, idemKey);
    const now = new Date().toISOString();
    const doc: RuleDraftDoc = existing?.doc ?? {
      id: idemKey, ruleKey, title, expression, status: 'DRAFT', version: 1, updatedAt: now,
    };
    if (existing === undefined) {
      await s.insert(KIND_RULE_DRAFT, idemKey, doc);
    }
    await s.put('idempotency:page.ruleDrafts.create', idemKey, { response: doc });
    return { ...doc, replayed: false };
  });

  return routes;
}
