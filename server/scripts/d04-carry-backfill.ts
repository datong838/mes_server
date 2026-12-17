/**
 * D04 承接键历史补挂脚本（可重跑幂等）
 *
 * 用法：
 *   ./node_modules/.bin/tsx scripts/d04-carry-backfill.ts --audit                 # 只读复核（补挂前后均可）
 *   ./node_modules/.bin/tsx scripts/d04-carry-backfill.ts --all --dry-run         # 预演：不写库，只输出计划计数
 *   ./node_modules/.bin/tsx scripts/d04-carry-backfill.ts --all --apply           # 正式补挂 P-01 + P-02 + D-83 uom（备份+单事务）
 *   ./node_modules/.bin/tsx scripts/d04-carry-backfill.ts --p01 --apply           # 单跑 P-01（可组合 --p02 / --uom）
 */
import { Pool } from 'pg';
import {
  auditCarryBackfill,
  backfillD83Uom,
  backfillP01,
  backfillP02,
} from '../src/data/carryBackfill.js';

const args = process.argv.slice(2);
const has = (k: string) => args.includes(`--${k}`);
const val = (k: string, d: string) => {
  const p = args.find((a) => a.startsWith(`--${k}=`));
  return p ? p.slice(k.length + 3) : d;
};
const dbUrl = val('db', process.env.MES_DATABASE_URL ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01');
const tenantId = val('tenant', process.env.DEV_TENANT_ID ?? '11111111-1111-4111-8111-111111111111');
const apply = has('apply') && !has('dry-run');
const dryRun = !apply;

const pool = new Pool({ connectionString: dbUrl });
try {
  const out: Record<string, unknown> = { db: dbUrl.replace(/\/\/[^@]*@/, '//***@'), tenantId, apply, dryRun };
  const auditOnly = has('audit') || (!has('p01') && !has('p02') && !has('uom') && !has('all'));
  if (auditOnly && !apply) {
    out.audit = await auditCarryBackfill(pool, tenantId);
  } else {
    const results: Record<string, unknown> = {};
    if (has('p01') || has('all')) results.p01 = await backfillP01(pool, { tenantId, dryRun });
    if (has('p02') || has('all')) results.p02 = await backfillP02(pool, { tenantId, dryRun });
    if (has('uom') || has('all')) results.uom = await backfillD83Uom(pool, { tenantId, dryRun });
    out.results = results;
    out.audit = await auditCarryBackfill(pool, tenantId);
  }
  console.log(JSON.stringify(out, null, 2));
} finally {
  await pool.end();
}
