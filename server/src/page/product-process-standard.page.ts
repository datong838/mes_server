/**
 * product-process-standard.page.ts —— 产品工艺标准（标准成品率 + 单支重）（2026-12-09）
 *
 * 为什么新起模块：这两个参数在老系统里都没有可用数据源，不是迁移遗漏，是设计缺失：
 *   - 标准成品率：老库 productionrate(goodscode/occurdate/rate/makeoutperson/remark) 存在但 **0 行**；
 *   - 单支重：老库 pubclxx 只有 gg（格式自由："649.5*20*1mm" / "500ml" / "M20*100" / "大号"）
 *     与 zlbz（实测是牌号不是重量，4926 行仅 2 行有值），无法推导。
 * 所以这两项必须建档，不能从老库编造。表见 db/migrations/0005_yield_weight_transfer.sql。
 *
 * 产品主键口径：product_code = product_spec.code = 排产 khddcpzpgxb.cpdm（实测 XD-01-0278 存在 3 条）。
 *
 * 端点：
 *   GET  product-process-standard/yield-list   标准成品率列表（keyword / productCode / withValue）
 *   POST product-process-standard/yield-upsert 新增或改版（同 tenant+product_code+effective_from 覆盖）
 *   GET  product-process-standard/weight-list  单支重列表
 *   POST product-process-standard/weight-upsert
 *
 * 版本纪律：改值不覆盖历史——同一产品同一生效日才覆盖，不同生效日新增一条，旧值保留。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ProcessStandardRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'query' | 'command';
}

export const PROCESS_STANDARD_PAGES: ProcessStandardRouteDef[] = [
  { path: 'product-process-standard/yield-list', method: 'GET', kind: 'query' },
  { path: 'product-process-standard/yield-upsert', method: 'POST', kind: 'command' },
  { path: 'product-process-standard/weight-list', method: 'GET', kind: 'query' },
  { path: 'product-process-standard/weight-upsert', method: 'POST', kind: 'command' },
];

function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown; value?: unknown } | null;
  const body = i?.body ?? i?.value ?? input;
  if (!body || typeof body !== 'object') throw pageFail('INVALID_ARGUMENT', '请求体必须是对象', 400);
  return body as Record<string, unknown>;
}

function needStr(v: unknown, name: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
const FIELD_LABELS: Record<string, string> = {productCode: '产品编码'};
  if (!s) throw pageFail('INVALID_ARGUMENT', `请填写${FIELD_LABELS[name] ?? '必填项'}`, 400);
  return s;
}

function needRate(v: unknown, name: string): number {
  const x = typeof v === 'number' ? v : Number(String(v ?? '').trim());
  if (!Number.isFinite(x) || x <= 0 || x > 100) {
    throw pageFail('INVALID_ARGUMENT', `${name} 必须是 0–100 之间的数值，收到 ${String(v)}`, 400);
  }
  return x;
}

function needPositive(v: unknown, name: string): number {
  const x = typeof v === 'number' ? v : Number(String(v ?? '').trim());
  if (!Number.isFinite(x) || x <= 0) {
    throw pageFail('INVALID_ARGUMENT', `${name} 必须是正数，收到 ${String(v)}`, 400);
  }
  return x;
}

function needDate(v: unknown, name: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw pageFail('INVALID_ARGUMENT', `${name} 必须是 YYYY-MM-DD，收到 ${s || '(空)'}`, 400);
  }
  return s;
}

export function createProcessStandardHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 标准成品率：列表 ────────────────────────────────────────────────
  routes.set('GET product-process-standard/yield-list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const keyword = (str(query?.keyword) ?? '').trim();
    const productCode = (str(query?.productCode) ?? '').trim();
    const tenantId = currentTenantId();

    const where: string[] = ['s.tenant_id = $1'];
    const args: unknown[] = [tenantId];
    if (productCode) { args.push(productCode); where.push(`s.product_code = $${args.length}`); }
    if (keyword) {
      args.push(`%${keyword}%`);
      where.push(`(s.product_code ilike $${args.length} or coalesce(s.note,'') ilike $${args.length})`);
    }

    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from product_yield_standard s where ${where.join(' and ')}`, args);
    const total = Number(cnt.rows[0]?.c ?? 0);

    const argN = args.length;
    const r = await pool.query(
      `select s.id, s.product_code, s.standard_rate, s.tolerance_pp,
              s.status, s.note, s.created_at, s.updated_at, to_char(s.effective_from,'YYYY-MM-DD') as effective_from_txt
         from product_yield_standard s
        where ${where.join(' and ')}
        order by s.product_code, s.effective_from desc
        limit ${pageSize} offset ${(page - 1) * pageSize}`,
      args);

    return {
      items: r.rows.map((x) => ({
        id: x.id,
        productCode: x.product_code,
        standardRate: Number(x.standard_rate),
        tolerancePp: x.tolerance_pp === null ? null : Number(x.tolerance_pp),
        effectiveFrom: x.effective_from_txt,
        status: x.status,
        note: x.note ?? '',
        updatedAt: x.updated_at,
      })),
      total, page, pageSize,
      note: '标准成品率 = 工艺应达成的产出率（%）；现有系统 productionrate 表 0 行，本表已承接老库物料级成品率 wlmz.qcRate 的非零真实值（0/NULL 未补录，待业务确认），其余由工艺岗维护。',
    };
  });

  // ── 标准成品率：新增/改版 ──────────────────────────────────────────
  routes.set('POST product-process-standard/yield-upsert', async (input) => {
    const b = bodyOf(input);
    const productCode = needStr(b.productCode, 'productCode');
    const standardRate = needRate(b.standardRate, 'standardRate');
    const effectiveFrom = needDate(b.effectiveFrom, 'effectiveFrom');
    const tolerancePp = b.tolerancePp === undefined || b.tolerancePp === null || b.tolerancePp === ''
      ? null : needRate(b.tolerancePp, 'tolerancePp');
    const note = (str(b.note) ?? '').slice(0, 200);
    const tenantId = currentTenantId();

    const r = await pool.query(
      `insert into product_yield_standard
         (tenant_id, product_code, standard_rate, tolerance_pp, effective_from, note)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (tenant_id, product_code, effective_from) do update
         set standard_rate = excluded.standard_rate,
             tolerance_pp  = excluded.tolerance_pp,
             note          = excluded.note,
             updated_at    = now(),
             row_version   = product_yield_standard.row_version + 1
       returning id, product_code, standard_rate, tolerance_pp, row_version, to_char(effective_from,'YYYY-MM-DD') as effective_from_txt`,
      [tenantId, productCode, standardRate, tolerancePp, effectiveFrom, note || null]);

    const x = r.rows[0];
    return {
      id: x.id, productCode: x.product_code,
      standardRate: Number(x.standard_rate),
      tolerancePp: x.tolerance_pp === null ? null : Number(x.tolerance_pp),
      effectiveFrom: x.effective_from_txt,
      rowVersion: Number(x.row_version),
      note: '同一产品同一生效日覆盖；不同生效日新增一条并保留旧版。',
    };
  });

  // ── 单支重：列表 ──────────────────────────────────────────────────
  routes.set('GET product-process-standard/weight-list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const keyword = (str(query?.keyword) ?? '').trim();
    const productCode = (str(query?.productCode) ?? '').trim();
    const codeKind = (str(query?.codeKind) ?? '').trim();
    const tenantId = currentTenantId();

    const where: string[] = ['w.tenant_id = $1'];
    const args: unknown[] = [tenantId];
    if (codeKind) { args.push(codeKind); where.push(`w.code_kind = $${args.length}`); }
    if (productCode) { args.push(productCode); where.push(`w.product_code = $${args.length}`); }
    if (keyword) {
      args.push(`%${keyword}%`);
      where.push(`(w.product_code ilike $${args.length} or coalesce(w.note,'') ilike $${args.length})`);
    }

    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from product_unit_weight w where ${where.join(' and ')}`, args);
    const total = Number(cnt.rows[0]?.c ?? 0);

    const r = await pool.query(
      `select w.id, w.product_code, w.code_kind, w.unit_weight_kg, w.length_mm, w.source_kind,
              w.status, w.note, to_char(w.effective_from,'YYYY-MM-DD') as effective_from_txt
         from product_unit_weight w
        where ${where.join(' and ')}
        order by w.product_code, w.effective_from desc
        limit ${pageSize} offset ${(page - 1) * pageSize}`,
      args);

    return {
      items: r.rows.map((x) => ({
        id: x.id,
        productCode: x.product_code,
        codeKind: x.code_kind,
        unitWeightKg: Number(x.unit_weight_kg),
        lengthMm: x.length_mm === null ? null : Number(x.length_mm),
        sourceKind: x.source_kind,
        effectiveFrom: x.effective_from_txt,
        status: x.status,
        note: x.note ?? '',
      })),
      total, page, pageSize,
      note: '单支重 = 每支重量(kg)；现有数据 pubclxx.gg 格式自由无法推导，本表为新建档。',
    };
  });

  // ── 单支重：新增/改版 ─────────────────────────────────────────────
  routes.set('POST product-process-standard/weight-upsert', async (input) => {
    const b = bodyOf(input);
    const productCode = needStr(b.productCode, 'productCode');
    const codeKind = (str(b.codeKind) ?? 'product').toLowerCase();
    if (!['product', 'item'].includes(codeKind)) {
      throw pageFail('INVALID_ARGUMENT', `codeKind 只能是 product/item，收到 ${codeKind}`, 400);
    }
    const unitWeightKg = needPositive(b.unitWeightKg, 'unitWeightKg');
    const effectiveFrom = needDate(b.effectiveFrom, 'effectiveFrom');
    const lengthMm = b.lengthMm === undefined || b.lengthMm === null || b.lengthMm === ''
      ? null : needPositive(b.lengthMm, 'lengthMm');
    const sourceKind = (str(b.sourceKind) ?? 'manual').toLowerCase();
    if (!['manual', 'drawing', 'formula'].includes(sourceKind)) {
      throw pageFail('INVALID_ARGUMENT', `sourceKind 只能是 manual/drawing/formula，收到 ${sourceKind}`, 400);
    }
    const note = (str(b.note) ?? '').slice(0, 200);
    const tenantId = currentTenantId();

    const r = await pool.query(
      `insert into product_unit_weight
         (tenant_id, code_kind, product_code, unit_weight_kg, length_mm, source_kind, effective_from, note)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (tenant_id, code_kind, product_code, effective_from) do update
         set unit_weight_kg = excluded.unit_weight_kg,
             length_mm      = excluded.length_mm,
             source_kind    = excluded.source_kind,
             note           = excluded.note,
             updated_at     = now(),
             row_version    = product_unit_weight.row_version + 1
       returning id, product_code, code_kind, unit_weight_kg, length_mm, to_char(effective_from,'YYYY-MM-DD') as effective_from_txt`,
      [tenantId, codeKind, productCode, unitWeightKg, lengthMm, sourceKind, effectiveFrom, note || null]);

    const x = r.rows[0];
    return {
      id: x.id, productCode: x.product_code, codeKind: x.code_kind,
      unitWeightKg: Number(x.unit_weight_kg),
      lengthMm: x.length_mm === null ? null : Number(x.length_mm),
      effectiveFrom: x.effective_from_txt,
    };
  });

  return routes;
}
