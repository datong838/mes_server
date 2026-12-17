/**
 * D01 数据承接/核对脚本（可重跑幂等）
 *
 * 用法：
 *   ./node_modules/.bin/tsx scripts/d01-data-carry.ts --audit                # 只读：交付两层差异 + 采购行/良率现状核对
 *   ./node_modules/.bin/tsx scripts/d01-data-carry.ts --yield --apply        # 承接良率（wlmz.qcRate 非零 293 物料）
 *   ./node_modules/.bin/tsx scripts/d01-data-carry.ts --purchase --apply     # D-85 采购行价格回填（含 data_carry_backup）
 *   --dry-run 不写库，只输出计划写入计数；--carry-date=YYYY-MM-DD 指定良率承接生效日（默认当天东八区）。
 */
import { Pool } from 'pg';
import { auditDeliveryCarry, backfillPurchaseLinePrices, carryYieldStandards } from '../src/data/deliveryYieldCarry.js';

const args = process.argv.slice(2);
const has = (k: string) => args.includes(`--${k}`);
const val = (k: string, d: string) => {
  const p = args.find((a) => a.startsWith(`--${k}=`));
  return p ? p.slice(k.length + 3) : d;
};
const dbUrl = val('db', process.env.MES_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01');
const tenantId = val('tenant', process.env.DEV_TENANT_ID ?? '11111111-1111-4111-8111-111111111111');
const carryDate = val('carry-date', new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date()));
const apply = has('apply') && !has('dry-run');

const pool = new Pool({ connectionString: dbUrl });
try {
  const out: Record<string, unknown> = { db: dbUrl.replace(/\/\/[^@]*@/, '//***@'), tenantId, carryDate, apply };
  if (has('audit') || (!has('yield') && !has('purchase'))) {
    out.delivery = await auditDeliveryCarry(pool, tenantId);
    out.purchase = await backfillPurchaseLinePrices(pool, { tenantId, dryRun: true });
    out.yield = await carryYieldStandards(pool, { tenantId, carryDate, dryRun: true });
  } else {
    if (has('yield')) out.yield = await carryYieldStandards(pool, { tenantId, carryDate, dryRun: !apply });
    if (has('purchase')) out.purchase = await backfillPurchaseLinePrices(pool, { tenantId, dryRun: !apply });
  }
  console.log(JSON.stringify(out, null, 2));
} finally {
  await pool.end();
}
