/**
 * 物料主数据映射（2026-12-05）
 *
 * 背景：页面上「物料名称 / 规格 / 牌号」这三类列长期整列空白，原因不是前端没渲染，
 * 而是各自查的表里根本没有名字——业务明细表只带编码。老库有两套编码体系，两套主数据：
 *
 *   型材体系  legacy.full.wlmz  ：wlxh（型材号，形如 XD-01-0001）→ wlmc 名称 / bz 断面规格 / t_bjcz 牌号
 *   材料体系  legacy.full.pubclxx：cldm（材料代码，形如 03010019）→ clmc 名称 / gg 规格
 *
 * 实测：wlmz 905 行（wlmc 100%、bz 有值部分、t_bjcz 565 行含 6063 之类）；
 *      pubclxx 4,926 行（clmc 100%、gg 3,045 行）。
 *
 * 纪律：查不到就返回 undefined，由页面显示「来源缺失」——**不拿编码充名字**。
 * 两套体系各按各的表查，不做「前缀转换」这种猜法（wlmz 里只有 1 行带 ':' 前缀，ltrim 掉即可）。
 */
import type { Pool } from 'pg';
import { currentTenantId } from '../http/request-context.js';

export interface MaterialInfo {
  name: string;
  spec: string;
  grade: string;
}

/** 一次取回两套主数据，按编码归一成一张表（型材优先，材料补位）。 */
export async function materialInfoMap(pool: Pool): Promise<Map<string, MaterialInfo>> {
  const tenantId = currentTenantId();
  const [profiles, materials] = await Promise.all([
    pool.query<{ code: string; name: string; spec: string; grade: string }>(
      `select ltrim(coalesce(doc->>'wlxh',''), ':') code,
              max(coalesce(doc->>'wlmc','')) name,
              max(coalesce(doc->>'bz','')) spec,
              max(coalesce(doc->>'t_bjcz','')) grade
         from records_data where tenant_id=$1 and kind='legacy.full.wlmz'
        group by 1`,
      [tenantId],
    ),
    pool.query<{ code: string; name: string; spec: string }>(
      `select coalesce(doc->>'cldm','') code,
              max(coalesce(doc->>'clmc','')) name,
              max(coalesce(doc->>'gg','')) spec
         from records_data where tenant_id=$1 and kind='legacy.full.pubclxx'
        group by 1`,
      [tenantId],
    ),
  ]);
  const map = new Map<string, MaterialInfo>();
  for (const m of materials.rows) {
    if (!m.code) continue;
    map.set(m.code, { name: m.name, spec: m.spec, grade: '' });
  }
  for (const p of profiles.rows) {
    if (!p.code) continue;
    const prev = map.get(p.code);
    map.set(p.code, {
      name: p.name || (prev?.name ?? ''),
      spec: p.spec || (prev?.spec ?? ''),
      grade: p.grade || (prev?.grade ?? ''),
    });
  }
  return map;
}

/** 只要名字的旧调用方用这个（保持与原 profileNames 同签名语义）。 */
export async function materialNames(pool: Pool): Promise<Map<string, string>> {
  const info = await materialInfoMap(pool);
  const out = new Map<string, string>();
  for (const [code, v] of info) if (v.name) out.set(code, v.name);
  return out;
}
