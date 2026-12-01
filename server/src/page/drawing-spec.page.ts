/**
 * drawing-spec.page.ts —— 图纸/规格（Frontend `DrawingSpecApi` 的真实现）
 *
 * 前端声明（`pages/d/drawingSpec/drawingSpec.tsx`）：
 *   list(query: { keyword?, page, pageSize }): Promise<{ items: DrawingSpecItem[]; total: number }>
 *   get(id: string): Promise<DrawingSpecItem>
 *   DrawingSpecItem { id, drawingNo, name, revision, specParams: Record<string,string|number>, updatedAt }
 *
 * 老库对应数据：
 *   `wlmz` **905 行**（73 列：型材型号/名称/膜厚/支重/定尺/定尺误差/颜色/合金状态/时效/包装支数…）
 *   `wlPmNo` **1,430 行**（43 列：型材号/客户料号/产品长度/热处理/时效参数/硬度要求…）
 *
 * 映射：
 *   id        ← wlxh（型材型号，唯一）
 *   drawingNo ← wlxh
 *   name      ← wlmc（wlmz）/ khcpmc（wlPmNo 无名称列时退回 wlxh）
 *   revision  ← wlPmNo.pmNO（型材号，实测与 wlxh 不同则是另一个版本标识）；无则 'A'
 *   specParams ← 挑有业务含义且**实测有值**的列（不是把 73 列全塞进去）
 *   updatedAt ← endupdate
 *
 * 两表同 `wlxh` 但**不是一一对应**：wlmz 905 行、wlPmNo 1,430 行，一个型材号可能对应多个
 * 客户料号（按 khdm 区分）。所以 list 以 wlmz 为主表，left join wlPmNo 取第一条作为 revision。
 *
 * 路由：
 *   GET /api/tnet/drawing-specs        列表（?keyword=&page=&pageSize=）
 *   GET /api/tnet/drawing-specs/{}     单条
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface DrawingSpecRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const DRAWING_SPEC_PAGES: DrawingSpecRouteDef[] = [
  { path: 'drawing-specs', method: 'GET', kind: 'query' },
  { path: 'drawing-specs/{}', method: 'GET', kind: 'query' },
];

export interface DrawingSpecItem {
  id: string;
  drawingNo: string;
  name: string;
  revision: string;
  specParams: Record<string, string | number>;
  updatedAt: string;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
}

/**
 * 实测 `wlPmNo.pmNO` 905 行是字面量 `'normalPmno'`（垃圾值），`pmno`（小写）1,430 行全 null。
 * 所以 revision 要过滤掉这个哨兵值，取不到就退回 'A'。这是数据驱动的兜底，不是猜。
 */
const DIRTY_REVISIONS = new Set(['normalpmno', 'normal', 'null', 'undefined', '']);
function pickRevision(pm: Record<string, unknown> | null): string {
  const raw = String(pm?.pmNO ?? '').trim();
  if (!raw || DIRTY_REVISIONS.has(raw.toLowerCase())) {
    const alt = String(pm?.samePmno ?? '').trim();
    if (alt && !DIRTY_REVISIONS.has(alt.toLowerCase())) return alt;
    return 'A';
  }
  return raw;
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

/**
 * 从 73 列的 wlmz 行里挑出**实测有值**的关键规格。
 * 每项都对应一个具体列名，取不到值就不放进 specParams（不塞空字符串凑数）。
 */
export function extractSpecParams(d: Record<string, unknown>, pm: Record<string, unknown> | null): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const putNum = (k: string, v: unknown) => {
    const n = Number(v);
    if (v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(n) && n !== 0) out[k] = n;
  };
  const putStr = (k: string, v: unknown) => {
    const s = String(v ?? '').trim();
    if (s) out[k] = s;
  };
  putNum('pieceMassKg', d.productWeight);      // 支重
  putNum('lengthMm', d.fixLength);             // 定尺
  putNum('lengthToleranceMm', d.fixLengthError); // 定尺误差
  putNum('coatingUm', d.mz);                   // 膜厚
  putNum('piecesPerPack', d.perBoxCount);      // 每箱支数
  putStr('colorCode', d.iColor);               // 颜色
  putStr('temper', d.hjzt);                    // 合金状态
  putStr('aging', d.ageing);                   // 时效
  putStr('packing', d.bzfs);                   // 包装方式
  putStr('materialGrade', d.clcz);             // 材质
  if (pm) {
    putStr('customerItemCode', pm.khcpbm);     // 客户料号
    putStr('pmNo', pm.pmNO);                   // 型材号
    putNum('lengthToleranceMm2', pm.fixLenError);
    putStr('agingParam', pm.agePara);          // 时效参数
    putStr('hardnessRequirement', pm.ydyq);    // 硬度要求
    putStr('heatTreat', pm.heatTreat);         // 热处理
  }
  return out;
}

export function createDrawingSpecHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET drawing-specs', async (input) => {
    const q = queryOf(input);
    const page = Math.max(1, Number(q.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 20)));
    const keyword = str(q.keyword);
    const offset = (page - 1) * pageSize;

    const rows = await pool.query(
      `select w.key, w.doc,
              (select p.doc from records_data p
                where p.tenant_id=w.tenant_id and p.kind='legacy.full.wlPmNo'
                  and p.doc->>'wlxh' = w.doc->>'wlxh'
                order by p.key limit 1) pm
         from records_data w
        where w.tenant_id=$1 and w.kind='legacy.full.wlmz'
          and ($3::text is null
               or w.doc->>'wlxh' ilike '%'||$3||'%'
               or w.doc->>'wlmc' ilike '%'||$3||'%'
               or w.doc->>'khcpmc' ilike '%'||$3||'%')
        order by w.doc->>'wlxh'
        limit $2 offset $4`,
      [currentTenantId(), pageSize, keyword ?? null, offset]);

    const cnt = await pool.query(
      `select count(*)::int c from records_data
        where tenant_id=$1 and kind='legacy.full.wlmz'
          and ($2::text is null
               or doc->>'wlxh' ilike '%'||$2||'%'
               or doc->>'wlmc' ilike '%'||$2||'%'
               or doc->>'khcpmc' ilike '%'||$2||'%')`,
      [currentTenantId(), keyword ?? null]);

    const items: DrawingSpecItem[] = rows.rows.map((r) => {
      const d = r.doc as Record<string, unknown>;
      const pm = (r.pm as Record<string, unknown> | null) ?? null;
      return {
        id: String(d.wlxh ?? ''),
        drawingNo: String(d.wlxh ?? ''),
        name: String(d.wlmc ?? d.khcpmc ?? d.wlxh ?? ''),
        revision: pickRevision(pm),
        specParams: extractSpecParams(d, pm),
        updatedAt: String(d.endupdate ?? ''),
      };
    });
    return { items, total: cnt.rows[0].c, page, pageSize };
  });

  routes.set('GET drawing-specs/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const r = await pool.query(
      `select w.doc,
              (select p.doc from records_data p
                where p.tenant_id=w.tenant_id and p.kind='legacy.full.wlPmNo'
                  and p.doc->>'wlxh' = w.doc->>'wlxh'
                order by p.key limit 1) pm
         from records_data w
        where w.tenant_id=$1 and w.kind='legacy.full.wlmz' and btrim(w.doc->>'wlxh')=btrim($2)
        limit 1`,
      [currentTenantId(), id]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `图纸 ${id} 不存在`, 404);
    const d = r.rows[0].doc as Record<string, unknown>;
    const pm = (r.rows[0].pm as Record<string, unknown> | null) ?? null;
    const item: DrawingSpecItem = {
      id: String(d.wlxh ?? ''),
      drawingNo: String(d.wlxh ?? ''),
      name: String(d.wlmc ?? d.khcpmc ?? d.wlxh ?? ''),
      revision: pickRevision(pm),
      specParams: extractSpecParams(d, pm),
      updatedAt: String(d.endupdate ?? ''),
    };
    // 附原始行（对照用），前端会忽略额外字段
    return { item, raw: { wlmz: d, wlPmNo: pm } };
  });

  return routes;
}
