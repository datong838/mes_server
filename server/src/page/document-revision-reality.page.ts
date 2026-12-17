/**
 * document-revision-reality.page.ts —— 文件修订待办的真数底（2026-12-11 Q88）
 *
 * 页面 /page/document-revision-draft（documentRevisionDraftVisual）原来写死三条待办：
 *   DOC-2026-008 挤压作业指导书（V2，文件编制 吴敏，待修订）
 *   DOC-2026-012 来料检验记录模板（V1，文件编制 吴敏，待修订）
 *   DOC-2026-021 设备点检异常处置流程（V4，文件编制 郑昊，已送审）
 * 初始草稿也写死 title='补充交班检查要求'，例外说明写死「DOC-2026-008 的 V2 仍是当前生效版本」。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   · document 2 行：LEGACY_DEFAULT_document（占位）+ 2023050001（title 与 code 相同，status=draft）
 *   · document_revision 1 行
 *   · DOC- / EMP- / SB- 前缀在真库全部 0 命中 —— 页面上的编号都是编的
 *   → 真库只有 1 条可用文档，且标题、版本、责任人都不完整；页面应显示它并标注「未填/未取得」，不编造待办。
 *
 * 端点：
 *   GET page/document-revision-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface DocumentRevisionRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const DOCUMENT_REVISION_REALITY_PAGES: DocumentRevisionRealityRouteDef[] = [
  { path: 'page/document-revision-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createDocumentRevisionRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/document-revision-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from document where tenant_id=$1) documents,
         (select count(*)::int from document where tenant_id=$1 and code <> 'LEGACY_DEFAULT_document') valid_documents,
         (select count(*)::int from document_revision where tenant_id=$1) revisions,
         (select count(*)::int from document where tenant_id=$1 and status='published') published`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const docs = await pool.query(
      `select d.code, d.title, d.status, d.document_kind,
              coalesce(dept.name,'') department_name,
              (select count(*)::int from document_revision r where r.document_id = d.id) revision_count
         from document d
         left join department dept on dept.id = d.department_id
        where d.tenant_id=$1 and d.code <> 'LEGACY_DEFAULT_document'
        order by d.code`,
      [tenantId],
    );

    const valid = num(c.valid_documents);

    return {
      summary: {
        documents: num(c.documents),
        validDocuments: valid,
        revisions: num(c.revisions),
        published: num(c.published),
      },
      documents: docs.rows.map((r: Record<string, unknown>) => ({
        code: String(r.code ?? ''),
        title: String(r.title ?? ''),
        status: String(r.status ?? ''),
        documentKind: String(r.document_kind ?? ''),
        departmentName: String(r.department_name ?? ''),
        revisionCount: num(r.revision_count),
      })),
      available: valid > 0,
      reason: valid > 0
        ? `现有数据有 ${valid} 条非占位文档，可按实际文档办理修订。`
        : '现有数据没有非占位的文件记录（document 只有 LEGACY_DEFAULT 占位），没有任何文件可修订。',
      note: `现有数据：document ${num(c.documents)} 行（非占位 ${valid} 行）、document_revision ${num(c.revisions)} 行、已发布 ${num(c.published)} 行。`
        + '页面上的 DOC-/EMP-/SB- 前缀编号在现有数据 0 命中，本页不再编造待办；标题或版本缺失时如实显示「未填 / 未取得」。',
    };
  });

  return routes;
}
