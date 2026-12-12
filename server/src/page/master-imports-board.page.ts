/**
 * master-imports-board.page.ts —— /page/master-imports 的真实口径（F7）
 *
 * 为什么要有这个端点：`/page/master-imports` 原来整页跑本地 `fixtures.json`
 * （943 行、DRILL-* 202 处、`synthetic: true`），在内存里造法人草稿、导入批次、期初批次与退役执行。
 * 逐表核过真库后，真实情况是：
 *   legal_entity 1 行（张家港旭德铝制品有限公司 / XIDE）
 *   site 1 行（XIDE-01 旭德铝制品 / Asia/Shanghai）
 *   import_template_revision 0 / import_target_manifest_revision 0 / import_target_manifest_item 0
 *     → 受控导入模板从未发布，任何"预览/提交法人草稿"都无模板可依
 *   legacy.full.temp_order 47 / tempMjxx 1,692 / temp_store 1,051 / temp_sbxx 82  → 四类暂存确有真行
 *   records_data kind=masterImportDraft 2 条（type=order，各 1 行）
 *   records_data kind=masterRetirement 1 条（device XD-42，status=pending）
 *   cash_account_opening 0 行 → 无期初批次
 *
 * 端点只做只读投影，不造任何对象：页面拿到什么就显示什么，空的地方由页面显式空态。
 *
 * 路由：GET page/master-imports-board
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface MasterImportsBoardRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MASTER_IMPORTS_BOARD_PAGES: MasterImportsBoardRouteDef[] = [
  { path: 'page/master-imports-board', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const KIND_IMPORT_DRAFT = 'masterImportDraft';
const KIND_RETIREMENT = 'masterRetirement';

/** 四类暂存与 endpoint 既有 page/masterImports 的 IMPORT_SOURCES 保持一致。 */
const IMPORT_SOURCES: Array<{ type: string; table: string; label: string }> = [
  { type: 'order', table: 'temp_order', label: '订单导入' },
  { type: 'mold', table: 'tempMjxx', label: '模具信息导入' },
  { type: 'store', table: 'temp_store', label: '库存导入' },
  { type: 'device', table: 'temp_sbxx', label: '设备导入' },
];

export function createMasterImportsBoardHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/master-imports-board', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const store = createJsonStore({ db: pool, tenantId, now: () => new Date() });

    const lr = await pool.query<Record<string, string>>(
      `select code, name, functional_currency, status, version::text
         from legal_entity where tenant_id = $1 order by created_at`,
      [tenantId],
    );
    const sr = await pool.query<Record<string, string>>(
      `select code, name, timezone, status, row_version::text
         from site where tenant_id = $1 order by created_at`,
      [tenantId],
    );
    const tr = await pool.query<Record<string, string>>(
      `select
         (select count(*) from import_template_revision where tenant_id = $1)::text          as import_templates,
         (select count(*) from import_target_manifest_revision where tenant_id = $1)::text   as manifest_revisions,
         (select count(*) from import_target_manifest_item where tenant_id = $1)::text       as manifest_items,
         (select count(*) from cash_account_opening where tenant_id = $1)::text              as openings,
         (select count(*) from business_partner where tenant_id = $1)::text                  as partners,
         (select count(*) from employee where tenant_id = $1)::text                          as employees,
         (select count(*) from label_template_revision where tenant_id = $1)::text           as label_templates`,
      [tenantId],
    );
    const t = tr.rows[0] ?? {};

    const sources: Array<Record<string, unknown>> = [];
    for (const src of IMPORT_SOURCES) {
      const c = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`,
        [tenantId, 'legacy.full.' + src.table],
      );
      sources.push({ ...src, rowCount: num(c.rows[0]?.c), status: 'staged' });
    }

    const draftRows = await store.list<Record<string, unknown>>(KIND_IMPORT_DRAFT, { limit: 200 });
    const drafts = draftRows.map((d) => ({
      id: d.key,
      type: String((d.doc as Record<string, unknown>)?.type ?? ''),
      table: String((d.doc as Record<string, unknown>)?.table ?? ''),
      rowCount: num((d.doc as Record<string, unknown>)?.rowCount),
      status: String((d.doc as Record<string, unknown>)?.status ?? ''),
      createdAt: String((d.doc as Record<string, unknown>)?.createdAt ?? ''),
      rowKeys: Array.isArray((d.doc as Record<string, unknown>)?.rows)
        ? ((d.doc as { rows: Array<Record<string, unknown>> }).rows[0]
          ? Object.keys((d.doc as { rows: Array<Record<string, unknown>> }).rows[0])
          : [])
        : [],
    }));

    const retireRows = await store.list<Record<string, unknown>>(KIND_RETIREMENT, { limit: 200 });
    const retirements = retireRows.map((r) => ({
      id: String((r.doc as Record<string, unknown>)?.retirementId ?? r.key),
      entityType: String((r.doc as Record<string, unknown>)?.entityType ?? ''),
      entityCode: String((r.doc as Record<string, unknown>)?.entityCode ?? ''),
      reason: String((r.doc as Record<string, unknown>)?.reason ?? ''),
      status: String((r.doc as Record<string, unknown>)?.status ?? ''),
      requestedAt: String((r.doc as Record<string, unknown>)?.requestedAt ?? ''),
    }));

    return {
      summary: {
        legalEntities: lr.rows.length,
        legalEntityName: lr.rows[0]?.name ?? '',
        sites: sr.rows.length,
        partners: num(t.partners),
        employees: num(t.employees),
        labelTemplates: num(t.label_templates),
        importTemplates: num(t.import_templates),
        manifestRevisions: num(t.manifest_revisions),
        manifestItems: num(t.manifest_items),
        openingBatches: num(t.openings),
        importDrafts: drafts.length,
        retirements: retirements.length,
      },
      legalEntities: lr.rows.map((r) => ({
        code: r.code, name: r.name,
        functionalCurrency: (r.functional_currency ?? '').trim(),
        status: r.status, version: r.version,
      })),
      sites: sr.rows.map((r) => ({
        code: r.code, name: r.name, timezone: r.timezone, status: r.status, version: r.row_version,
      })),
      sources,
      drafts,
      retirements,
      evidence:
        `逐表实测：legal_entity ${lr.rows.length} / site ${sr.rows.length} / business_partner ${num(t.partners)} / `
        + `employee ${num(t.employees)} / label_template_revision ${num(t.label_templates)}；`
        + `import_template_revision ${num(t.import_templates)} / import_target_manifest_revision ${num(t.manifest_revisions)} / `
        + `import_target_manifest_item ${num(t.manifest_items)} → 受控导入模板未发布，导入预览与提交无模板可依；`
        + `四类暂存 ${sources.map((s) => `${s.table} ${s.rowCount}`).join(' / ')}；`
        + `已存导入草稿 ${drafts.length} 条、退役申请 ${retirements.length} 条、期初批次 ${num(t.openings)} 批。`,
    };
  });

  return routes;
}
