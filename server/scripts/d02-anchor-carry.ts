/**
 * D02 锚点工时与收货补挂脚本（可重跑幂等）
 *
 * 用法：
 *   ./node_modules/.bin/tsx scripts/d02-anchor-carry.ts --audit              # 只读：锚点登记 + planned 收货核对计划
 *   ./node_modules/.bin/tsx scripts/d02-anchor-carry.ts --receipts --apply   # D-82 补挂有据的 planned 收货行（含 data_carry_backup）
 *   --dry-run 不写库，只输出计划写入计数。
 */
import { Pool } from 'pg';
import {
  auditAnchorAttribution,
  backfillPlannedReceiptLinks,
  computePlannedReceiptLinkPlan,
} from '../src/data/anchorAttribution.js';

const args = process.argv.slice(2);
const has = (k: string) => args.includes(`--${k}`);
const val = (k: string, d: string) => {
  const p = args.find((a) => a.startsWith(`--${k}=`));
  return p ? p.slice(k.length + 3) : d;
};
const dbUrl = val('db', process.env.MES_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01');
const tenantId = val('tenant', process.env.DEV_TENANT_ID ?? '11111111-1111-4111-8111-111111111111');
const apply = has('apply') && !has('dry-run');

const pool = new Pool({ connectionString: dbUrl });
try {
  const out: Record<string, unknown> = { db: dbUrl.replace(/\/\/[^@]*@/, '//***@'), tenantId, apply };
  if (has('audit') || (!has('receipts') && !has('anchors'))) {
    out.anchors = await auditAnchorAttribution(pool, tenantId);
    const plan = await computePlannedReceiptLinkPlan(pool, tenantId);
    out.receipts = {
      plannedTotal: plan.plannedTotal,
      plannedLinked: plan.plannedLinked,
      plannedMissing: plan.plannedMissing,
      unplannedTotal: plan.unplannedTotal,
      unplannedMissing: plan.unplannedMissing,
      unplannedWithException: plan.unplannedWithException,
      matched: plan.matched.length,
      unmatched: plan.unmatched.length,
      reasonCounts: plan.reasonCounts,
      qtyDiffersFromPoLine: plan.matched.filter((m) => m.qtyDiffers).length,
      sampleMatched: plan.matched.slice(0, 8).map((m) => ({
        receiptLineId: m.receiptLineId,
        legacyRef: m.legacyRef,
        orderNo: m.orderNo,
        lineNo: m.lineNo,
        purchaseOrderLineId: m.purchaseOrderLineId,
        legacyQty: m.legacyQty,
        newPoLineQty: m.newPoLineQty,
      })),
      sampleUnmatched: plan.unmatched.slice(0, 8),
    };
  } else {
    if (has('anchors')) out.anchors = await auditAnchorAttribution(pool, tenantId);
    if (has('receipts')) {
      out.receipts = await backfillPlannedReceiptLinks(pool, { tenantId, dryRun: !apply });
    }
  }
  console.log(JSON.stringify(out, null, 2));
} finally {
  await pool.end();
}
