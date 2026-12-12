/**
 * aux-ledger.page.ts —— 辅料领用 / 采购入库 双向台账（2026-12-08）
 *
 * 为什么另起端点而不改 `page/aux-material`：
 *   既有端点只派生「入库」侧（clrkdnr × pubclxx），被 `final-closing` 那批消费；
 *   本页需要**领用 / 入库两个页签**，且领用侧要带车间、批次、领用人。另起零回归风险。
 *
 * 数据源（均真实，实测）：
 *   入库：`legacy.full.clrkdnr`（9,808 行）× `pubclxx` 类别前缀过滤
 *   领用：`legacy.full.clckdnr`（31,814 行）× `pubclxx` 类别前缀过滤
 *
 * 辅料类别前缀（沿既有定义，来源 final-closing.page.ts AUX_CATS）：
 *   03 包装 · 20 劳保 · 22 化工 · 60 低值；all = 四类
 *
 * 字段可得性（领用侧，实测 `clckdnr` 键）：
 *   领料单 `ckdh` · 车间 `ckbmdm` · 物料 `cldm`→`pubclxx.clmc` · 批次 `clph` ·
 *   数量 `sl` · 单价 `csj` · 日期 `lysj` · 领用人 `lyrdm` · 退料量 `hssl`
 *   ⚠️ 该表**无金额列**：金额 = `sl × csj`（派生），并在返回里标 `amountDerived: true`
 *
 * 端点：GET page/aux-ledger?direction=in|out&kind=all|packaging|labor|chemical|lowValue&page&pageSize&keyword
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface AuxLedgerRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const AUX_LEDGER_PAGES: AuxLedgerRouteDef[] = [
  { path: 'page/aux-ledger', method: 'GET', kind: 'query' },
];

const AUX_CATS: Record<string, string[]> = {
  packaging: ['03'],
  labor: ['20'],
  chemical: ['22'],
  lowValue: ['60'],
  all: ['03', '20', '22', '60'],
};

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createAuxLedgerHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/aux-ledger', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const direction = (str(query?.direction) ?? 'in').toLowerCase();
    const kindParam = (str(query?.kind) ?? 'all').toLowerCase();
    const keyword = (str(query?.keyword) ?? '').trim();

    if (direction !== 'in' && direction !== 'out') {
      throw pageFail('INVALID_DIRECTION', `direction 只能是 in/out，收到 ${direction}`, 400);
    }
    const prefixes = AUX_CATS[kindParam];
    if (!prefixes) {
      throw pageFail('INVALID_KIND', `kind 只能是 ${Object.keys(AUX_CATS).join('/')}，收到 ${kindParam}`, 400);
    }

    const tenantId = currentTenantId();
    const isOut = direction === 'out';
    const lineKind = isOut ? 'legacy.full.clckdnr' : 'legacy.full.clrkdnr';
    const headKind = isOut ? null : 'legacy.full.clrkdml';
    const docNoField = isOut ? 'ckdh' : 'rkdh';

    // 关键词：物料编码/名称
    const args: unknown[] = [tenantId, lineKind, prefixes];
    let kwSql = '';
    if (keyword) {
      args.push(`%${keyword}%`);
      kwSql = ` and (r.doc->>'cldm' ilike $${args.length} or c.doc->>'clmc' ilike $${args.length})`;
    }

    const countR = await pool.query<{ c: string }>(
      `select count(*)::text c
         from records_data r
         join records_data c on c.tenant_id = r.tenant_id
                            and c.kind = 'legacy.full.pubclxx'
                            and c.doc->>'cldm' = r.doc->>'cldm'
        where r.tenant_id = $1 and r.kind = $2
          and left(coalesce(c.doc->>'cllb',''),2) = any($3::text[]) ${kwSql}`,
      args,
    );

    const listArgs = [...args, pageSize, (page - 1) * pageSize];
    const limitIdx = listArgs.length - 1;
    const offsetIdx = listArgs.length;

    const rowsR = await pool.query<{
      key: string; doc_no: string; dep: string; cldm: string; clmc: string; cllb: string;
      dw: string; qty: string; amount_raw: string; price_raw: string; batch: string; at: string; person: string; back: string;
    }>(
      `select r.key,
              coalesce(r.doc->>'${docNoField}','') doc_no,
              coalesce(r.doc->>'${isOut ? 'ckbmdm' : ''}','') dep,
              coalesce(r.doc->>'cldm','') cldm,
              coalesce(c.doc->>'clmc','') clmc,
              coalesce(c.doc->>'cllb','') cllb,
              coalesce(c.doc->>'jldw','') dw,
              coalesce(r.doc->>'sl','') qty,
              coalesce(r.doc->>'${isOut ? 'csj' : 'je'}','') amount_raw,
              coalesce(r.doc->>'${isOut ? '' : 'dj'}','') price_raw,
              coalesce(r.doc->>'${isOut ? 'clph' : 'ph'}','') batch,
              ${isOut ? "coalesce(r.doc->>'lysj','')" : "coalesce(nullif(r.doc->>'accDate',''), nullif(r.doc->>'jsDate',''), '')"} at,
              coalesce(r.doc->>'${isOut ? 'lyrdm' : ''}','') person,
              coalesce(r.doc->>'hssl','') back
         from records_data r
         join records_data c on c.tenant_id = r.tenant_id
                            and c.kind = 'legacy.full.pubclxx'
                            and c.doc->>'cldm' = r.doc->>'cldm'
        where r.tenant_id = $1 and r.kind = $2
          and left(coalesce(c.doc->>'cllb',''),2) = any($3::text[]) ${kwSql}
        order by ${isOut ? "coalesce(r.doc->>'lysj','')" : "coalesce(nullif(r.doc->>'accDate',''), nullif(r.doc->>'jsDate',''), '')"} desc
        limit $${limitIdx} offset $${offsetIdx}`,
      listArgs,
    );

    const items = rowsR.rows.map((x) => {
      const qty = Number(x.qty || 0);
      const amountRaw = Number(x.amount_raw || 0);
      // 出库侧 csj 实测为**金额**（515.84 / 40.2kg ≈ 12.83 元/kg 恒定），不是单价；
      // 入库侧 je 为金额、dj 为单价。故统一：金额直接取原列，单价按需反算。
      const priceExplicit = Number(x.price_raw || 0);
      const price = priceExplicit > 0 ? priceExplicit : (qty > 0 && amountRaw > 0 ? Math.round((amountRaw / qty) * 10000) / 10000 : null);
      return {
        id: x.key,
        docNo: x.doc_no,
        department: x.dep,
        materialCode: x.cldm,
        materialName: x.clmc || x.cldm,
        category: x.cllb,
        unit: x.dw,
        quantity: qty,
        unitPrice: price,
        amount: amountRaw ? round2(amountRaw) : null,
        amountDerived: false,
        unitPriceDerived: priceExplicit > 0 ? false : price !== null,
        batch: x.batch || null,
        occurredAt: x.at,
        person: x.person || null,
        returnedQty: isOut ? Number(x.back || 0) : null,
      };
    });

    return {
      items,
      total: Number(countR.rows[0]?.c ?? 0),
      page,
      pageSize,
      direction,
      kind: kindParam,
      notes: {
        amount: isOut ? '出库侧 csj 实测为金额列（非单价），金额直接取原值；单价 = 金额 ÷ 数量（派生）' : '入库侧 je 为金额、dj 为单价，均为原值',
        department: isOut ? '车间/部门为编码（ckbmdm），本库无部门名称字典' : '入库单无车间概念，该字段留空（不拿物料码冒充）',
        returned: isOut ? '退料量取 hssl（回损），语义待业务确认' : null,
      },
    };
  });

  return routes;
}
