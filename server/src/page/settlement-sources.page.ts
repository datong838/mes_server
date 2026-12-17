/**
 * settlement-sources.page.ts —— 结算来源 8 类的真源读取（F14 · 2026-12-12）
 *
 * 背景：`client/renderer/src/pages/d/salesSettlementVisual/sourcePreparation.ts` 原来
 * 用 14 个本地合成 source 对象（catalog 3 + sourceProfiles 11，全部 `synthetic:true`）冒充
 * 结算来源。F13 探针（`tasknet/治理-后续任务总排期-20261211/04-执行记录/F13-结算沙盘真源矩阵.md`）
 * 逐类核过真库承载，本端点只做一件事：**按类把真行读出来**，没有承载的类一律如实返回 0 行。
 *
 * 真库实测（2026-12-12，mes_911_ddl_probe，与 mes_shard_01 同数）：
 *   · 采购实收：老库 clrkdml 4,610 / clrkdnr 9,808（量 sl、价 dj、税 tax、额 je、税额 se 齐）；
 *     新库 goods_receipt 4,610 / goods_receipt_line 9,808 已承接，但**采购订单行 unit_price 全为 NULL**
 *     （9,808 行里 with_price = 0）→ 所以本类价税取老库明细，行版本用内容哈希。
 *   · 销售交付：新库 delivery 21,063 / delivery_line 55,007（承接自老库 fhdml 20,823，
 *     delivery_no ↔ fhdh 20,823/20,823 全对上）；价税经 sales_order_line，45,308/55,007 有单价；
 *     行版本 row_version 是真的 → 本类读新表。
 *   · 委外回收：新库 subcontract_receipt 只有 1 行（承接不全，老库 outDoRkdCata 1,985 行），
 *     老库此表只有 iQuantity/iWeight/amount（amount 实测为 0），无单价、无单位 → 单价与单位如实为空。
 *   · 销售退货：老库 xsfhdml.thbs='1' 810 张 + xsfhdnr（量 fhsl、价 fhjg、物料 wldm）；新库未承接。
 *   · 采购实退：老库 clrkdml.returnFlag='1' 仅 4 张 + clrkdnr；新库未承接 → 样本量 4 张如实标注。
 *   · 运输/折让/财务差异：无任何承载表（yfwlztz 77 行是金额调整，无审批属性；czrz 是操作日志）
 *     → 一律 blocked，不给行。
 *
 * 单位与往来方：老库明细表**没有单位列**（clrkdnr / xsfhdnr / outDoRkdCata 键里只有数量），
 * 单位取物料主数据 item.primary_uom_id（采购 3,225/3,225、销售 472/472 物料码全命中），
 * 往来方按 business_partner.code 解析（供应商 192/192、客户 32/32、委外 25/25 全命中）。
 * **这是替代口径，不是原单据自带**，行数据里用 uomOrigin / partnerOrigin 明写。
 *
 * 已结算历史 history[]：老库无「某来源行已结算多少」的回指表（xsjsdml 2 / xsjsdnr 16），
 * 新库 trade_settlement / settlement_allocation 全 0 → 本端点**不返回也不伪造历史**，
 * 只回 historyComplete:false，交由前端 inspectSelection 显式抛「历史全集未采齐」。见 H8。
 *
 * 端点：
 *   GET page/settlement-sources                  → 8 类清单（每类行数、真源、缺项、是否可接）
 *   GET page/settlement-sources?kind=<kind>      → 该类真实行（limit 默认 20，最大 200）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SettlementSourcesRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SETTLEMENT_SOURCES_PAGES: SettlementSourcesRouteDef[] = [
  { path: 'page/settlement-sources', method: 'GET', kind: 'query' },
];

/** 8 类来源：5 类可接（真行）、3 类无承载（空态）。 */
const KIND_META: Array<{
  kind: string;
  label: string;
  direction: 'payable' | 'receivable' | '';
  truth: 'legacy' | 'new' | '';
  blockedReason: string;
  missing: string[];
  note: string;
}> = [
  {
    kind: 'receipt',
    label: '采购实收',
    direction: 'payable',
    truth: 'legacy',
    blockedReason: '',
    missing: [],
    note: '现有数据 clrkdml/clrkdnr：量 sl、单价 dj、税率 tax、金额 je、税额 se 齐；'
      + '新库已承接 4,610/9,808 行；D-85 已把 5,244 行 confirmed 修订回填采购订单行主表（3,965 行 pending 保持空），本类价税仍与原单据明细一致，行版本用内容哈希（现有数据没有版本列）。',
  },
  {
    kind: 'subcontract',
    label: '委外回收',
    direction: 'payable',
    truth: 'legacy',
    blockedReason: '',
    missing: ['unitPrice', 'uom'],
    note: '现有数据 outDoRkdCata：数量 iQuantity、重量 iWeight、金额 amount（实测 0）；'
      + '无单价、无单位（单位不是本表字段，物料主数据也无物料码可关联）。新库 subcontract_receipt 只承接了 1 行。',
  },
  {
    kind: 'transport',
    label: '运输结算',
    direction: 'payable',
    truth: '',
    blockedReason: '现有数据没有运输结算承载表：yfwlztz 77 行是金额调整（无运单/承运方/里程），xsfhdml 只有运输方式与车牌、没有运费金额。',
    missing: ['docNo', 'quantity', 'unitPrice', 'taxRate'],
    note: '本类不渲染量价表，只在页面显示"现有数据没有承载单据（运输结算）"。',
  },
  {
    kind: 'delivery',
    label: '销售交付',
    direction: 'receivable',
    truth: 'new',
    blockedReason: '',
    missing: [],
    note: '新库 delivery/delivery_line（承接自现有数据 fhdml 20,823 张，delivery_no ↔ fhdh 全对上）：'
      + '数量 quantity、单位 uom_id、行版本 row_version 都是真的；价税经 sales_order_line，45,308/55,007 行有单价。',
  },
  {
    kind: 'sales_return',
    label: '销售退货',
    direction: 'receivable',
    truth: 'legacy',
    blockedReason: '',
    missing: ['taxRate'],
    note: '现有数据 xsfhdml.thbs=\'1\' 810 张 + xsfhdnr 明细（量 fhsl、价 fhjg、物料 wldm）；'
      + '新库未承接。thjlml/thjlnr 各只有 1 行（实质空表），不当主表用。',
  },
  {
    kind: 'purchase_return',
    label: '采购实退',
    direction: 'payable',
    truth: 'legacy',
    blockedReason: '',
    missing: [],
    note: '现有数据 clrkdml.returnFlag=\'1\' 仅 4 张 + clrkdnr 明细；新库未承接。样本量 4 张，页面须显性标注总量。',
  },
  {
    kind: 'allowance',
    label: '折让',
    direction: 'receivable',
    truth: '',
    blockedReason: '现有数据没有折让审批表：yfwlztz 77 行形态是金额调整（无审批回执、无原财务行、无原价税快照），inspectSelection 要求的三条断言链（approvedReceiptId / originalLine / originalPriceSnapshot / approvalPolicy）整条不存在。',
    missing: ['approvedReceiptId', 'originalLine', 'originalPriceSnapshot', 'approvalPolicy'],
    note: '本类不渲染量价表，只显示"现有数据没有承载单据（折让审批）"。',
  },
  {
    kind: 'financial_adjustment',
    label: '财务差异调整',
    direction: '',
    truth: '',
    blockedReason: '现有数据没有财务差异承载表：czrz 19,124 行是操作日志（xname/xdatetime/cs1..5），不是财务行；原财务行、价税快照、来源闭包、差异依据全缺。',
    missing: ['sourceFinancialLineId', 'priceSnapshotId', 'originalSourceClosure', 'differenceProof'],
    note: '本类不渲染量价表，只显示"现有数据没有承载单据（财务差异）"。',
  },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** 老库行版本替代口径：doc 内容 md5 取前 15 hex → 60 bit 正整数（inspectSelection 要求 1–19 位正整数串）。 */
const LEGACY_VERSION = (alias: string): string =>
  `(('x' || substr(md5(${alias}.doc::text), 1, 15))::bit(60)::bigint)::text`;

export function createSettlementSourcesHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  /** 采购明细（实收 / 实退共用，靠 returnFlag 分流）。 */
  const purchaseLines = (returnFlag: '0' | '1') => `
    with head as (
      select doc->>'rkdh' as doc_no, doc
        from records_data
       where tenant_id = $1 and kind = 'legacy.full.clrkdml'
         and coalesce(doc->>'returnFlag', '0') = '${returnFlag}'
    )
    select l.doc->>'_source'                                        as id,
           head.doc_no                                              as doc_no,
           coalesce(nullif(head.doc->>'rksj', ''), nullif(head.doc->>'lastUpdateDate', '')) as doc_date,
           head.doc->>'gysdm'                                       as partner_code,
           bp.name                                                  as partner_name,
           l.doc->>'cldm'                                           as item_code,
           i.name                                                   as item_name,
           (l.doc->>'sl')::numeric                                  as quantity,
           u.id::text                                               as uom_id,
           u.code                                                   as uom_code,
           u.name                                                   as uom_name,
           (l.doc->>'dj')::numeric                                  as unit_price,
           (l.doc->>'tax')::numeric                                 as tax_rate,
           (l.doc->>'je')::numeric                                  as amount,
           (l.doc->>'se')::numeric                                  as tax_amount,
           ${LEGACY_VERSION('l')}                                   as version
      from records_data l
      join head on head.doc_no = l.doc->>'rkdh'
      left join item i on i.tenant_id = l.tenant_id and i.code = l.doc->>'cldm'
      left join uom u on u.id = i.primary_uom_id
      left join business_partner bp on bp.tenant_id = l.tenant_id and bp.code = head.doc->>'gysdm'
     where l.tenant_id = $1 and l.kind = 'legacy.full.clrkdnr'
     order by 2, 1`;

  const deliveryLines = `
    select dl.id::text                                   as id,
           d.delivery_no                                 as doc_no,
           to_char(d.shipped_at, 'YYYY-MM-DD')           as doc_date,
           bp.code                                       as partner_code,
           bp.name                                       as partner_name,
           i.code                                        as item_code,
           i.name                                        as item_name,
           dl.quantity                                   as quantity,
           u.id::text                                    as uom_id,
           u.code                                        as uom_code,
           u.name                                        as uom_name,
           so.unit_price                                 as unit_price,
           so.tax_rate                                   as tax_rate,
           null::numeric                                 as amount,
           null::numeric                                 as tax_amount,
           dl.row_version::text                          as version
      from delivery_line dl
      join delivery d on d.id = dl.delivery_id and d.tenant_id = dl.tenant_id
      left join sales_order_line so on so.id = dl.sales_order_line_id
      left join item i on i.tenant_id = dl.tenant_id and i.id = so.item_id
      left join uom u on u.id = dl.uom_id
      left join business_partner bp on bp.tenant_id = dl.tenant_id and bp.id = d.customer_id
     where dl.tenant_id = $1
     order by 2, dl.line_no`;

  const subcontractReceipts = `
    select r.doc->>'_source'          as id,
           r.doc->>'djbh'             as doc_no,
           r.doc->>'fsrq'             as doc_date,
           r.doc->>'gysdm'            as partner_code,
           bp.name                    as partner_name,
           null::text                 as item_code,
           null::text                 as item_name,
           (r.doc->>'iQuantity')::numeric as quantity,
           null::text                 as uom_id,
           null::text                 as uom_code,
           null::text                 as uom_name,
           null::numeric              as unit_price,
           null::numeric              as tax_rate,
           (r.doc->>'amount')::numeric as amount,
           null::numeric              as tax_amount,
           ${LEGACY_VERSION('r')}     as version
      from records_data r
      left join business_partner bp on bp.tenant_id = r.tenant_id and bp.code = r.doc->>'gysdm'
     where r.tenant_id = $1 and r.kind = 'legacy.full.outDoRkdCata'
     order by 3 desc nulls last, 2`;

  const salesReturnLines = `
    with head as (
      select doc->>'xsfhdh' as doc_no, doc
        from records_data
       where tenant_id = $1 and kind = 'legacy.full.xsfhdml'
         and doc->>'thbs' = '1'
    )
    select l.doc->>'_source'              as id,
           head.doc_no                    as doc_no,
           head.doc->>'fhrq'              as doc_date,
           head.doc->>'khdm'              as partner_code,
           bp.name                        as partner_name,
           l.doc->>'wldm'                 as item_code,
           i.name                         as item_name,
           (l.doc->>'fhsl')::numeric      as quantity,
           u.id::text                     as uom_id,
           u.code                         as uom_code,
           u.name                         as uom_name,
           (l.doc->>'fhjg')::numeric      as unit_price,
           null::numeric                  as tax_rate,
           null::numeric                  as amount,
           null::numeric                  as tax_amount,
           ${LEGACY_VERSION('l')}         as version
      from records_data l
      join head on head.doc_no = l.doc->>'xsfhdh'
      left join item i on i.tenant_id = l.tenant_id and i.code = l.doc->>'wldm'
      left join uom u on u.id = i.primary_uom_id
      left join business_partner bp on bp.tenant_id = l.tenant_id and bp.code = head.doc->>'khdm'
     where l.tenant_id = $1 and l.kind = 'legacy.full.xsfhdnr'
     order by 2, 1`;

  const selectRow = (kind: string, tenantId: string): string | null => {
    if (kind === 'receipt') return purchaseLines('0');
    if (kind === 'purchase_return') return purchaseLines('1');
    if (kind === 'delivery') return deliveryLines;
    if (kind === 'subcontract') return subcontractReceipts;
    if (kind === 'sales_return') return salesReturnLines;
    return null;
  };

  /** 每类真源行数（kinds 清单用，与 rows 分页解耦）。 */
  const countOf = async (kind: string, tenantId: string): Promise<number> => {
    const q = (sql: string) => pool.query<{ n: string }>(sql, [tenantId]);
    if (kind === 'receipt' || kind === 'purchase_return') {
      const flag = kind === 'receipt' ? '0' : '1';
      const r = await q(`
        with head as (
          select doc->>'rkdh' as doc_no from records_data
           where tenant_id = $1 and kind = 'legacy.full.clrkdml'
             and coalesce(doc->>'returnFlag', '0') = '${flag}')
        select count(*)::text n from records_data l join head on head.doc_no = l.doc->>'rkdh'
         where l.tenant_id = $1 and l.kind = 'legacy.full.clrkdnr'`);
      return num(r.rows[0]?.n);
    }
    if (kind === 'delivery') {
      const r = await q('select count(*)::text n from delivery_line where tenant_id = $1');
      return num(r.rows[0]?.n);
    }
    if (kind === 'subcontract') {
      const r = await q(`select count(*)::text n from records_data where tenant_id = $1 and kind = 'legacy.full.outDoRkdCata'`);
      return num(r.rows[0]?.n);
    }
    if (kind === 'sales_return') {
      const r = await q(`
        with head as (select doc->>'xsfhdh' as doc_no from records_data
                       where tenant_id = $1 and kind = 'legacy.full.xsfhdml' and doc->>'thbs' = '1')
        select count(*)::text n from records_data l join head on head.doc_no = l.doc->>'xsfhdh'
         where l.tenant_id = $1 and l.kind = 'legacy.full.xsfhdnr'`);
      return num(r.rows[0]?.n);
    }
    return 0;
  };

  /** 承接与新表的旁证计数（页面要说清"新库有没有承接"，这是真数不是判断）。 */
  const evidence = async (tenantId: string) => {
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from goods_receipt where tenant_id=$1)::text        as goods_receipts,
         (select count(*) from goods_receipt_line where tenant_id=$1)::text   as goods_receipt_lines,
         (select count(*) from goods_receipt_line l join purchase_order_line po
             on po.id = l.purchase_order_line_id
            where l.tenant_id=$1 and po.unit_price is not null)::text        as goods_receipt_lines_priced,
         (select count(*) from subcontract_receipt where tenant_id=$1)::text  as subcontract_receipts,
         (select count(*) from delivery where tenant_id=$1)::text             as deliveries,
         (select count(*) from delivery_line where tenant_id=$1)::text        as delivery_lines,
         (select count(*) from delivery_line l join sales_order_line so
             on so.id = l.sales_order_line_id
            where l.tenant_id=$1 and so.unit_price is not null)::text        as delivery_lines_priced,
         (select count(*) from trade_settlement where tenant_id=$1)::text     as settlements,
         (select count(*) from settlement_allocation where tenant_id=$1)::text as allocations`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    return {
      goodsReceipts: num(x.goods_receipts),
      goodsReceiptLines: num(x.goods_receipt_lines),
      goodsReceiptLinesPriced: num(x.goods_receipt_lines_priced),
      subcontractReceipts: num(x.subcontract_receipts),
      deliveries: num(x.deliveries),
      deliveryLines: num(x.delivery_lines),
      deliveryLinesPriced: num(x.delivery_lines_priced),
      settlements: num(x.settlements),
      allocations: num(x.allocations),
    };
  };

  routes.set('GET page/settlement-sources', async (input) => {
    const page = asPageInput(input);
    const tenantId = currentTenantId();
    const query = page.query ?? {};
    const kind = String(query.kind ?? '').trim();

    if (!kind) {
      const kinds = [];
      for (const meta of KIND_META) {
        const total = meta.blockedReason ? 0 : await countOf(meta.kind, tenantId);
        kinds.push({ ...meta, total, ready: !meta.blockedReason && total > 0 });
      }
      return {
        kinds,
        evidence: await evidence(tenantId),
        historyComplete: false,
        note: '8 类来源逐类对现有数据：5 类有真行、3 类无承载表。'
          + '已结算历史（每行已结多少）现有数据没有回指表、新库 trade_settlement/settlement_allocation 全 0 行，'
          + '所以 historyComplete 一律 false —— 可结余量算不出来，页面按"历史全集未采齐"显式阻断，不补 0。',
      };
    }

    const meta = KIND_META.find((m) => m.kind === kind);
    if (!meta) throw pageFail('UNKNOWN_KIND', `未定义的结算来源类：${kind}`, 400);
    if (meta.blockedReason) {
      return {
        kind,
        label: meta.label,
        ready: false,
        total: 0,
        rows: [],
        blockedReason: meta.blockedReason,
        missing: meta.missing,
        note: meta.note,
        historyComplete: false,
      };
    }

    const limit = Math.min(200, Math.max(1, num(query.limit) || 20));
    const offset = Math.max(0, num(query.offset));
    const sql = selectRow(kind, tenantId);
    if (!sql) throw pageFail('UNKNOWN_KIND', `未定义的结算来源类：${kind}`, 400);

    const rows = await pool.query(
      `${sql} limit $2 offset $3`,
      [tenantId, limit, offset],
    );
    return {
      kind,
      label: meta.label,
      direction: meta.direction,
      truth: meta.truth,
      ready: true,
      total: await countOf(kind, tenantId),
      limit,
      offset,
      missing: meta.missing,
      note: meta.note,
      historyComplete: false,
      uomOrigin: kind === 'subcontract' ? 'none' : 'item.primary_uom_id（现有明细无单位列，取物料主单位）',
      partnerOrigin: 'business_partner.code 解析',
      rows: rows.rows.map((r: Record<string, unknown>) => ({
        id: str(r.id),
        docNo: str(r.doc_no),
        docDate: str(r.doc_date),
        partnerCode: str(r.partner_code),
        partnerName: str(r.partner_name),
        itemCode: str(r.item_code),
        itemName: str(r.item_name),
        quantity: str(r.quantity),
        uomId: str(r.uom_id),
        uomCode: str(r.uom_code),
        uomName: str(r.uom_name),
        unitPrice: str(r.unit_price),
        taxRate: str(r.tax_rate),
        amount: str(r.amount),
        taxAmount: str(r.tax_amount),
        version: str(r.version),
        versionKind: meta.truth === 'new' ? 'row_version' : 'content_hash',
      })),
    };
  });

  return routes;
}
