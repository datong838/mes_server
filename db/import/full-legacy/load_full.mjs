#!/usr/bin/env node
// 全列导入器（第 2 批）：JSONL → records_data
// 配套：load_full.py（产 JSONL）、gen_empty_schema.py（空表结构记录）
//
// 特点：
//   1. 流式读（大表 produceWorkers 200MB+ 不进内存）
//   2. 按记录自带的 kind 写入（数据表 legacy.full.<表> / 空表 legacy.schema.<表>）
//   3. 幂等：只删自己的 kind（legacy.full.<表> / legacy.schema.<表>），再全量插入
//      —— 源数据行数变少也不会残留旧行
//   4. 每 1000 条一批，参数化插入（无转义风险）
//
// 重跑语义（源头 CSV 更新后，配合 load_full.py --all 一起跑）：
//   py --all 逐表重写 JSONL：有数据 → 原子替换；无 CSV → 置空文件（不删文件，见坑 1）；
//   有 CSV 但 0 行 → 保留原文件里的 legacy.schema.* 结构记录（见坑 2）。
//   本脚本 --all 再**剪除库里本批没有对应 JSONL 的旧表**：
//   正常流程下 py 的置空已让库清空，剪除是兜底（目录里手动少文件、或误埋假 kind 时生效）。
//   只按 kind 第三段比对，且只动 legacy.full.* / legacy.schema.*，不碰新系统实体。
//
// 用法：
//   node load_full.mjs khddnr            # 单表（只覆盖该表）
//   node load_full.mjs --all             # 全部 182 张（含剪除已消失的表）
//   node load_full.mjs --all --no-prune  # 全部导入但不剪除（排查时用）
//   node load_full.mjs --verify          # 只核对已入库结果
//
//   # 灌正式库 mes_shard_01（租户不同，必须显式传；不传会 FK 违约 → 0 行）
//   DATABASE_URL='postgres://mrpmes@127.0.0.1:5432/mes_shard_01' \
//   TENANT_ID='11111111-1111-4111-8111-111111111111' node load_full.mjs --all
//
// 🐞 踩坑记录（2026-12-01）
//   【坑 3】源头删掉整张表时，库里会永久残留
//     每张表导入前确实 `delete ... where kind in (full, schema)`，看起来覆盖干净；
//     但这个 delete 只对"本批循环到的表"生效。如果源头把某张表整个删了，
//     `_jsonl` 里不再有它 → 循环不会碰它 → 库里那批旧行永远留着。
//     现在 `--all` 会先按 kind 第三段比对一次，把"库里存在、本批没有 JSONL"的表删掉，
//     并打印 `[prune] ...` 便于审计；`--no-prune` 可关闭。
//
//   【坑 4】自测方法（别只看"完成 182 表"这一行）
//     剪除逻辑的正确性靠埋假数据验：往 records_data 插 2 行 `legacy.full.zzz_gone`
//     和 1 行 `legacy.schema.zzz_gone`，跑 `--all`，结束后这 3 行必须消失。
//     另外每次重跑前后都要比对总数：
//       重跑前 1,391,028 数据行 + 72 空表结构 = 1,391,100
//       `--verify` 之后必须仍是这个数；数字变了就是有表没生成或被误清。
//
//   【坑 5】正式库 tenant_id 与测试库不同（2026-12-01 灌 mes_shard_01 时撞到）
//     records_data.tenant_id 外键指向 auth.tenant；测试库只有 2222…（测试租户A），
//     正式库只有 1111…（旭德铝制品）。TENANT 写死会导致**每张表 insert 都 FK 违约**，
//     而报错被逐表 catch 收进失败列表，最终只打印「完成 0 表 / 0 行」+ 10 条失败样例，
//     极易误判成"JSONL 没生成"。现在支持 TENANT_ID 环境变量，灌正式库必须显式传。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Client } = require('../../../server/node_modules/pg');

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 租户可配：测试库 auth.tenant 里是 2222…（测试租户A），正式库 mes_shard_01 里是
// 1111…（旭德铝制品）。写死测试租户会在正式库上外键违约（表象：0 表 0 行 + FK 报错）。
// 源 CSV 本就是旭德的数据，灌正式库必须显式传 TENANT_ID=11111111-1111-4111-8111-111111111111。
const TENANT = process.env.TENANT_ID || '22222222-2222-4222-8222-222222222222';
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
    if (mode === '--all') {
      // 剪除 PG 里"本批已经没有对应 JSONL"的旧表。
      // 每张表导入前已经 delete 自己的 kind，但如果源头删掉了整张表，
      // _jsonl 里不再有它 → 循环不会碰它 → 旧数据永久留在库里（脏数据）。
      // 这里按 kind 第三段（表名）比对，只动 legacy.full.* / legacy.schema.*。
      const present = new Set(tables);
      const existing = await c.query(
        `select distinct split_part(kind,'.',3) t from records_data
          where tenant_id=$1 and (kind like 'legacy.full.%' or kind like 'legacy.schema.%')`, [TENANT]);
      const stale = existing.rows.map((r) => r.t).filter((t) => t && !present.has(t));
      if (stale.length) {
        if (args.includes('--no-prune')) {
          console.log(`[prune] 跳过剪除 ${stale.length} 张（--no-prune）: ${stale.join(', ')}`);
        } else {
          const del = await c.query(
            `delete from records_data
              where tenant_id=$1 and split_part(kind,'.',3) = any($2::text[])
                and (kind like 'legacy.full.%' or kind like 'legacy.schema.%')`,
            [TENANT, stale]);
          console.log(`[prune] 源数据已无这些表，删除库内残留 ${del.rowCount} 行: ${stale.join(', ')}`);
        }
      }
    }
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
