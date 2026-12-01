#!/usr/bin/env node
// C 档列真实使用率复核
//
// 背景：第 1 步把 1,507 列判为 C 档（进扩展属性）。但抽样 khddnr 发现 37 个 C 档列里
// 22 个在老数据中 100% 有值 —— 说明"语义上无对应"不等于"业务上没用"。
// 本脚本对 1,507 个 C 档槽位逐列回扫真实数据，产出非空率，作为"是否值得提为正式字段"的依据。
//
// 用法：node audit_c_usage.mjs [每表采样行数=5000]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Client } = require('../../../server/node_modules/pg');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB = process.env.DATABASE_URL || 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '22222222-2222-4222-8222-222222222222';
const SAMPLE = Number(process.argv[2] || 5000);

const c = new Client({ connectionString: DB });
await c.connect();

const slots = (await c.query(
  `select slot_key, source_table, source_column, value_type, semantic_hint
     from entity_attribute_slot order by source_table, source_column`)).rows;
const byTable = new Map();
for (const s of slots) {
  if (!byTable.has(s.source_table)) byTable.set(s.source_table, []);
  byTable.get(s.source_table).push(s);
}

const out = [];
for (const [table, list] of byTable) {
  const kind = `legacy.full.${table}`;
  const has = await c.query('select 1 from records_data where tenant_id=$1 and kind=$2 limit 1', [TENANT, kind]);
  if (!has.rowCount) {
    for (const s of list) out.push({ ...s, sample: 0, nonnull: 0, rate: null, verdict: '空表（无数据可测）' });
    continue;
  }
  const cols = list.map((s) => s.source_column);
  // 用子查询采样，避免大表全扫
  const agg = cols.map((col) =>
    `count(*) filter (where d.doc->>'${col}' is not null and btrim(d.doc->>'${col}')<>'')::int as "${col}"`).join(',');
  const r = await c.query(
    `with d as (select doc from records_data where tenant_id=$1 and kind=$2 limit ${SAMPLE})
     select count(*)::int n, ${agg} from d`, [TENANT, kind]);
  const row = r.rows[0];
  const n = row.n;
  for (const s of list) {
    const nonnull = row[s.source_column] ?? 0;
    const rate = n ? +(nonnull / n * 100).toFixed(1) : null;
    let verdict = '未使用（全空）';
    if (rate === null) verdict = '空表（无数据可测）';
    else if (rate >= 99.9) verdict = '全量在用（应考虑提为正式字段）';
    else if (rate >= 50) verdict = '多数在用（提为正式字段）';
    else if (rate > 0) verdict = '部分在用（扩展属性足够）';
    out.push({ ...s, sample: n, nonnull, rate, verdict });
  }
}

const fp = path.join(HERE, '..', '..', '..', '..', 'tasknet', '收尾探查-扩展属性真实使用率.csv');
const head = 'slot_key,source_table,source_column,value_type,采样行数,有值行数,非空率%,判定,语义提示';
const lines = [head];
const esc = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
for (const o of out) {
  lines.push([o.slot_key, o.source_table, o.source_column, o.value_type, o.sample, o.nonnull, o.rate, o.verdict, o.semantic_hint].map(esc).join(','));
}
fs.writeFileSync(fp, '\ufeff' + lines.join('\n'), 'utf8');

const cq = {};
for (const o of out) cq[o.verdict] = (cq[o.verdict] || 0) + 1;
console.log('槽位', out.length, '→', JSON.stringify(cq));
console.log('输出:', fp);
await c.end();
