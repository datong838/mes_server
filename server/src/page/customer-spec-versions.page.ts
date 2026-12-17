/**
 * customer-spec-versions.page.ts —— 客户工程资料的「规格版本对照」（2026-12-10）
 *
 * 为什么新建这个端点：原 `page/customerConfirm` 返回的 22 条其实是**工程文档**（docFileDetails），
 * 而且 customerName 里装的是文档标题，跟「客户工程资料的版本对照」不是一回事。
 * 真正能支撑这个页面的数据在：
 *   · product_spec_revision —— 规格版本（329,493 行 = 锚点 307,199 + 真实 22,294；
 *     真实行里只有 1,078 行有合金牌号，9,521 个有版本的规格中 8,683 个版本行全空、只有 56 个「两版都有内容」）
 *   · customer-engineering  —— 客户产品资料（905 条，可按 materialCode 取客户名与产品名）
 *
 * **必须排除锚点**：`LEGACY_DEFAULT_product_spec` 挂了 307,199 个版本（revision_no 1..307199），
 * 那是迁移时把报工行挂到默认锚点上的产物，不是真实版本历史，绝不能当版本展示。
 *
 * 端点：
 *   GET page/customer-spec-versions                  —— 有多版本历史的规格清单
 *   GET page/customer-spec-versions?specCode=XD-...  —— 该规格最近两版对照
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SpecVersionRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SPEC_VERSION_PAGES: SpecVersionRouteDef[] = [
  { path: 'page/customer-spec-versions', method: 'GET', kind: 'query' },
];

const ANCHOR = 'LEGACY_DEFAULT_product_spec';

export function createSpecVersionHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/customer-spec-versions', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const specCode = (str(query?.specCode) ?? '').trim();

    if (specCode) {
      // 同一个 code 可能存在**多行 product_spec**（实测 XD-41-0007 有 4 行，只有 1 行挂版本），
      // 所以不能 limit 1 随便取第一行。优先「有实质字段的版本最多」那行，其次才是行数最多的：
      // 实测 22,294 条真实版本行里 21,772 条只有 revision_no、没有合金牌号——纯空壳会把真正有内容的行挤掉。
      const spec = await pool.query<{ id: string; code: string; customer_item_code: string }>(
        `select s.id, coalesce(s.code,'') code, coalesce(s.customer_item_code,'') customer_item_code
           from product_spec s
           left join product_spec_revision r on r.spec_id = s.id and r.tenant_id = s.tenant_id
          where s.tenant_id=$1 and s.code=$2 and coalesce(s.code,'')<>$3
          group by s.id, s.code, s.customer_item_code
          order by count(r.alloy_grade) desc, count(r.id) desc
          limit 1`, [tenantId, specCode, ANCHOR]);
      if (spec.rowCount === 0) throw pageFail('SPEC_NOT_FOUND', `规格 ${specCode} 不存在或为锚点`, 404);
      // 最近两版：有实质字段的优先（(alloy_grade is not null) desc），再按版本号倒序。
      // 这样「1389 版全是空壳」的规格不会拿两条空行糊弄用户；两版都没有内容时前端会显示「来源缺失」。
      const revs = await pool.query(
        `select revision_no, alloy_grade, temper, surface_code, color_code,
                length_mm, length_tolerance_mm, linear_mass_kg_m, piece_mass_kg,
                coating_um, hardness_requirement, pieces_per_pack,
                to_char(valid_from,'YYYY-MM-DD') valid_from, status
           from product_spec_revision
          where tenant_id=$1 and spec_id=$2
          order by (alloy_grade is not null) desc, revision_no desc limit 2`, [tenantId, spec.rows[0].id]);
      const contentQ = await pool.query<{ c: string }>(
        `select count(*) filter (where alloy_grade is not null)::text c
           from product_spec_revision where tenant_id=$1 and spec_id=$2`, [tenantId, spec.rows[0].id]);
      const norm = (x: any) => ({
        revisionNo: Number(x.revision_no ?? 0),
        alloyGrade: x.alloy_grade ?? '',
        temper: x.temper ?? '',
        surfaceCode: x.surface_code ?? '',
        colorCode: x.color_code ?? '',
        lengthMm: x.length_mm === null ? null : Number(x.length_mm),
        lengthToleranceMm: x.length_tolerance_mm === null ? null : Number(x.length_tolerance_mm),
        linearMassKgM: x.linear_mass_kg_m === null ? null : Number(x.linear_mass_kg_m),
        pieceMassKg: x.piece_mass_kg === null ? null : Number(x.piece_mass_kg),
        coatingUm: x.coating_um === null ? null : Number(x.coating_um),
        hardness: x.hardness_requirement ?? '',
        piecesPerPack: x.pieces_per_pack === null ? null : Number(x.pieces_per_pack),
        validFrom: x.valid_from ?? '',
        status: x.status ?? '',
      });
      // 客户与产品名按规格编码去客户产品资料里取（实测 905 条，可按 code 对上）
      // 客户名与产品名取型材档案 wlmz（wlxh = 规格编码）：wlmc 是产品名，khdm 是客户代码。
      // 客户中文名要走 pubkhxx，名字常空 → 取不到就空着，不编。
      const ce = await pool.query<{ customer_code: string; material_name: string }>(
        `select btrim(doc->>'khdm') customer_code, btrim(doc->>'wlmc') material_name
           from records_data
          where tenant_id=$1 and kind='legacy.full.wlmz' and btrim(doc->>'wlxh')=$2 limit 1`,
        [tenantId, specCode]).catch(() => ({ rows: [] as any[] } as any));
      return {
        specCode,
        customerItemCode: spec.rows[0].customer_item_code,
        customerCode: ce.rows?.[0]?.customer_code ?? '',
        productName: ce.rows?.[0]?.material_name ?? '',
        contentRevisions: Number(contentQ.rows[0]?.c ?? 0),
        revisions: revs.rows.map(norm),
        note: '版本来自 product_spec_revision，取「有实质字段（合金牌号）的最近两版」优先，其次版本号倒序；'
          + '产品名与客户代码取型材档案 wlmz（wlxh=规格编码）；客户中文名现有数据常为空，取不到就空着。'
          + '锚点 LEGACY_DEFAULT_product_spec（307,199 个假版本）已排除；同 code 多行 product_spec 时取有内容版本最多的那行。'
          + '注意现有数据多数版本行只有版本号没有内容（22,294 行里 21,772 行合金为空），此时两版都显示「来源缺失」。',
      };
    }

    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 30));
    // 口径与详情端点一致：先按 spec_id 聚合（同 code 多行 product_spec 各算各的），
    // 再按 code 取「有内容版本最多 / 版本最多」那行——详情端点 order by count(alloy_grade) desc, count(id) desc 取的就是它。
    // 不设版本上限：实测 34 个规格超过 10 版（0102 = 1,389 版、A = 1,281 版）。
    // 排序优先 content_revs：实测 9,521 个有版本的规格里 8,683 个版本行全空（只有 revision_no），
    // 只按行数排会让首屏被 0102（1,389 个空壳版）占满，真正能对照的只有 56 个「两版都有内容」的规格。
    const CTE = `
      with per as (
        select s.id, s.code, count(r.id) revs, count(r.alloy_grade) content_revs,
               max(r.revision_no) latest, max(coalesce(s.customer_item_code,'')) customer_item_code
          from product_spec s
          join product_spec_revision r on r.spec_id = s.id and r.tenant_id = s.tenant_id
         where s.tenant_id = $1 and coalesce(s.code,'') not in ('', $2)
         group by s.id, s.code
      ), by_code as (
        select code, max(revs) revs, max(content_revs) content_revs,
               max(latest) latest, max(customer_item_code) customer_item_code
          from per group by code having max(revs) >= 2
      )`;
    // order by 必须写 by_code.xxx：输出列别名 revs 是 text，写成 order by revs 会变字符串排序
    //（'928' > '91' > '9'，实测首屏错成 0103/0103B/0111，1389 版的 0102 被排到后面）。
    const r = await pool.query<{
      code: string; revs: string; content_revs: string; latest: string; customer_item_code: string;
    }>(
      `${CTE}
       select code, revs::text revs, content_revs::text content_revs, latest::text latest, customer_item_code
         from by_code
        order by by_code.content_revs desc, by_code.revs desc, by_code.code
        limit $3 offset $4`,
      [tenantId, ANCHOR, pageSize, (page - 1) * pageSize]);
    const total = await pool.query<{ c: string; comparable: string }>(
      `${CTE} select count(*)::text c, count(*) filter (where content_revs >= 2)::text comparable from by_code`,
      [tenantId, ANCHOR]);
    return {
      items: r.rows.map((x) => ({
        specCode: x.code, revisions: Number(x.revs), contentRevisions: Number(x.content_revs),
        latestRevisionNo: Number(x.latest), customerItemCode: x.customer_item_code ?? '',
      })),
      total: Number(total.rows[0]?.c ?? 0),
      totalComparable: Number(total.rows[0]?.comparable ?? 0),
      page, pageSize,
      note: '列出所有有 ≥2 个版本历史的规格（实测 942 个：908 个 2~10 版、34 个超 10 版，最多 1,389 版）；'
        + '其中两版都有实质内容、可做对照的 56 个（totalComparable），排在前面。'
        + '锚点 LEGACY_DEFAULT_product_spec（307,199 个假版本）不含在内；同 code 多行 spec 时取有内容版本最多的那行。',
    };
  });

  return routes;
}
