#!/usr/bin/env node
// 全列导入器（第 2 批）：JSONL → records_data
// 配套：load_full.py（产 JSONL）、gen_empty_schema.py（空表结构记录）
//
// 特点：
//   1. 流式读（大表 produceWorkers 200MB+ 不进内存）
//   2. 按记录自带的 kind 写入（数据表 legacy.full.<表> / 空表 legacy.schema.<表>）
//   3. 幂等：只删自己的 kind（legacy.full.<表> / legacy.schema.<表>）
//   4. 每 1000 条一批，参数化插入（无转义风险）
//
// 用法：
//   node load_full.mjs khddnr            # 单表
//   node load_full.mjs --all             # 全部 182 张
//   node load_full.mjs --verify          # 只核对已入库结果
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Client } = require('../../../server/node_modules/pg');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TENANT = '22222222-2222-4222-8222-222222222222';
const DB = process.env.DATABASE_URL || 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const BATCH = 1000;

async function flush(c, batch) {
  if (!batch.length) return 0;
  const vals = [];
  const ph = batch.map((rec, j) => {
    const o = j * 4;
    vals.push(TENANT, rec.kind, rec.key, JSON.stringify(rec.doc));
    return `($${o + 1},$${o + 2},$${o + 3},$${o + 4}::jsonb,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
  });
  const sql = `insert into records_data(tenant_id,kind,key,doc,version,created_at,updated_at)
               values ${ph.join(',')}
               on conflict (tenant_id,kind,key) do update set doc=excluded.doc, updated_at=CURRENT_TIMESTAMP`;
  const r = await c.query(sql, vals);
  return r.rowCount;
}

async function importTable(c, table) {
  const file = path.join(HERE, '_jsonl', `${table}.jsonl`);
  if (!fs.existsSync(file)) return { table, skipped: true };
  await c.query('delete from records_data where tenant_id=$1 and kind in ($2,$3)',
    [TENANT, `legacy.full.${table}`, `legacy.schema.${table}`]);
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let batch = [];
  let done = 0;
  const kinds = new Set();
  for await (const line of rl) {
    if (!line) continue;
    const rec = JSON.parse(line);
    kinds.add(rec.kind);
    batch.push(rec);
    if (batch.length >= BATCH) {
      done += await flush(c, batch);
      batch = [];
    }
  }
  done += await flush(c, batch);
  return { table, rows: done, kinds: [...kinds] };
}

const args = process.argv.slice(2);
const mode = args[0];
const c = new Client({ connectionString: DB });
await c.connect();
console.log(`库=${DB.split('/').pop()}  租户=${TENANT.slice(0, 8)}…`);

try {
  if (mode === '--verify') {
    const r = await c.query(
      `select split_part(kind,'.',3) t,
              count(*) filter (where kind like 'legacy.full.%')::int rows,
              count(*) filter (where kind like 'legacy.schema.%')::int schema_rows
         from records_data
        where tenant_id=$1 and (kind like 'legacy.full.%' or kind like 'legacy.schema.%')
        group by 1 order by 2 desc`, [TENANT]);
    const tot = r.rows.reduce((a, x) => a + x.rows, 0);
    const withData = r.rows.filter((x) => x.rows > 0).length;
    const emptyTab = r.rows.filter((x) => x.schema_rows > 0).length;
    console.log(`有数据 ${withData} 张 / 空表结构 ${emptyTab} 张 / 数据行合计 ${tot}`);
    r.rows.slice(0, 10).forEach((x) => console.log(`  ${x.t}: 数据行=${x.rows} 结构行=${x.schema_rows}`));
  } else {
    const tables = mode === '--all'
      ? fs.readdirSync(path.join(HERE, '_jsonl')).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).sort()
      : args;
    let totalRows = 0;
    let totalTab = 0;
    const fail = [];
    const t0 = Date.now();
    for (const t of tables) {
      const s = Date.now();
      try {
        const r = await importTable(c, t);
        if (r.skipped) { fail.push(`${t}(无JSONL)`); continue; }
        totalRows += r.rows;
        totalTab++;
        if (r.rows > 20000 || Date.now() - s > 2500) console.log(`  ${t}: ${r.rows} 行 (${Date.now() - s}ms)`);
      } catch (e) {
        fail.push(`${t}: ${e.message.slice(0, 60)}`);
      }
    }
    console.log(`\n完成 ${totalTab} 表 / ${totalRows} 行 / 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (fail.length) console.log('失败:', fail.slice(0, 10));
  }
} finally {
  await c.end();
}
