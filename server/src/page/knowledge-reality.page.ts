/**
 * knowledge-reality.page.ts —— 岗位知识文章的真数底（2026-12-11 Q89）
 *
 * 页面 /page/knowledge-article-draft、/page/wiki-draft、/page/knowledge-scope 各写死三条待办：
 *   KB-2026-021 挤压岗位知识 · 交班要点（待审阅，正文 1,240 字，知识维护员 周工）
 *   KB-2026-018 时效岗位知识 · 温控参数（来源变化，周工）
 *   KB-2026-023 / 025 …（编写中，仓管员 郑莉）
 * 初始草稿与「责任岗」也写死；例外说明里嵌着 KB-2026-021。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   · kb_article 0 行、kb_article_revision 0 行
 *   · 表字段齐全（id/version/status/code/title/kind/owner_role_id/current_revision_id），只是没有任何文章
 *   → 知识库没有可写的文章，三页只能显示空态，不能预置本地待办。
 *
 * 端点：
 *   GET page/knowledge-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface KnowledgeRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const KNOWLEDGE_REALITY_PAGES: KnowledgeRealityRouteDef[] = [
  { path: 'page/knowledge-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createKnowledgeRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/knowledge-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from kb_article where tenant_id=$1) articles,
         (select count(*)::int from kb_article_revision where tenant_id=$1) revisions,
         (select count(*)::int from kb_article where tenant_id=$1 and status='published') published`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const rows = await pool.query(
      `select code, title, kind, status, version,
              (select count(*)::int from kb_article_revision r where r.article_id = a.id) revision_count
         from kb_article a
        where a.tenant_id=$1
        order by a.code`,
      [tenantId],
    );

    const articles = num(c.articles);
    return {
      summary: {
        articles,
        revisions: num(c.revisions),
        published: num(c.published),
      },
      articles: rows.rows.map((r: Record<string, unknown>) => ({
        code: String(r.code ?? ''),
        title: String(r.title ?? ''),
        kind: String(r.kind ?? ''),
        status: String(r.status ?? ''),
        version: String(r.version ?? ''),
        revisionCount: num(r.revision_count),
      })),
      available: articles > 0,
      reason: articles > 0
        ? `现有数据有 ${articles} 篇知识库文章，可按实际文章办理。`
        : '现有数据没有知识库文章（kb_article 0 行、kb_article_revision 0 行）：没有文章就没有待审阅、待复核或待编写的知识件。',
      note: '岗位知识需要有文章本体与修订记录两样原件；现有这两张表都是 0 行，'
        + '本页不预置本地待办，也不按写死字数或作者生成内容。',
    };
  });

  return routes;
}
