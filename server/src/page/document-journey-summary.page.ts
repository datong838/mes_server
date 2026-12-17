/**
 * document-journey-summary.page.ts —— 文件与知识跟进页的真实口径（2026-12-11 C4）
 *
 * 页面 /page/document-journey 的文件清单直接复用 GET page/knowledgeScope（老库 docFileDetails 22 行）；
 * 本端点只补三件页面要用、但那个接口没有的数：
 *   ① 文件状态分布（待审 / 已审）—— 真源 records_data.doc->>'fileState'
 *   ② 知识文章数（kb_article）与受控输出任务数（report_output_job）
 *   ③ 最近上传时间与站点名（site）
 *
 * 库里真实情况（逐表 count，不猜）：
 *   legacy.full.docFileDetails 22 行（待审 18 / 已审 4，全部 A0，上传 2023-05-22）
 *   kb_article 0、kb_article_revision 0      → 知识 0 篇
 *   report_output_job / _artifact / _profile 0 → 受控输出 0 条（也没有前端在用的输出端点）
 *   document 2（均 draft，其中 1 行是 LEGACY_DEFAULT 锚点）、document_revision 1（LEGACY，0 字节）
 *
 * 端点：GET page/document-journey-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface DocumentJourneySummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const DOCUMENT_JOURNEY_SUMMARY_PAGES: DocumentJourneySummaryRouteDef[] = [
  { path: 'page/document-journey-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createDocumentJourneySummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/document-journey-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from records_data
            where tenant_id = $1 and kind = 'legacy.full.docFileDetails')::text            as files,
         (select count(*) from records_data
            where tenant_id = $1 and kind = 'legacy.full.docFileDetails'
              and doc->>'fileState' = '待审')::text                                        as pending,
         (select count(*) from records_data
            where tenant_id = $1 and kind = 'legacy.full.docFileDetails'
              and doc->>'fileState' = '已审')::text                                        as reviewed,
         (select max(doc->>'fileUploadDate') from records_data
            where tenant_id = $1 and kind = 'legacy.full.docFileDetails')                  as latest_upload,
         (select count(*) from kb_article where tenant_id = $1)::text                      as articles,
         (select count(*) from report_output_job where tenant_id = $1)::text               as output_jobs,
         (select count(*) from document where tenant_id = $1)::text                        as documents,
         (select name from site where tenant_id = $1 and status = 'active'
            order by created_at limit 1)                                                   as site_name`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        files: num(x.files),
        pending: num(x.pending),
        reviewed: num(x.reviewed),
        articles: num(x.articles),
        outputJobs: num(x.output_jobs),
        documents: num(x.documents),
        latestUpload: String(x.latest_upload ?? ''),
        siteName: String(x.site_name ?? ''),
      },
      note: '文件来自现有数据 docFileDetails（22 行，待审 18 / 已审 4，全部 A0 版，上传 2023-05-22）；'
        + 'kb_article 0 行（知识库没有文章）、report_output_job 0 行（没有受控输出任务）；'
        + '新库 document 只有 2 行且都是 draft（其中 1 行是 LEGACY 锚点），不当作业务单据。',
    };
  });

  return routes;
}
