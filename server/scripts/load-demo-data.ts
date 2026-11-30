#!/usr/bin/env tsx
/**
 * load-demo-data.ts —— 把老库（xd2025）脱敏数据灌进测试库，作为联调/演示的真实数据底。
 *
 * 为什么要有这一步：测试库里原来只有手工造的 27 行业务样例，页面一打开就是空表，
 * "功能做好"无从验证。老库已有 13 表 / 35,954 行脱敏数据（客户 C###、人员 E###、
 * 金额 ×0.87），用它当测试数据比继续手搓假数可靠得多。
 *
 * 落法：kind = `legacy.<原表名>`，key = 业务主键（见 export_legacy_ndjson.py 的 PRIMARY_KEY），
 * doc = 原列 + `_source` 元信息。**不冒充新业务 kind**，页面要用的字段映射另做（不在这里偷换）。
 *
 * 幂等：先删本租户下所有 `legacy.%` 行，再整批灌入；重复跑结果一致。
 *
 * 用法：
 *   npx tsx scripts/load-demo-data.ts [--ndjson /tmp/legacy-xd2025.ndjson] [--dry]
 *   前置：python3 scripts/export_legacy_ndjson.py（生成 NDJSON 并逐表对账）
 */
import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Pool } from 'pg';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = process.env.DEMO_TENANT ?? '22222222-2222-4222-8222-222222222222';
// scripts → server → cloud → mrpmes（四层），manifest 在 mrpmes/docs 下
const MANIFEST = new URL('../../../docs/部分数据资料补齐/20261121-A/manifest.json', import.meta.url);

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

interface Row { kind: string; key: string; doc: unknown }

async function main(): Promise<void> {
  const ndjson = arg('--ndjson', '/tmp/legacy-xd2025.ndjson');
  const dry = process.argv.includes('--dry');
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf-8')) as {
    batch: string; files: Array<{ table: string; rows: number }>;
  };
  const expectByTable = new Map(manifest.files.map((f) => [f.table, f.rows]));

  const pool = new Pool({ connectionString: DB, max: 4 });
  const seen = new Map<string, number>();      // kind -> 行数
  const keys = new Set<string>();              // kind|key 去重（主键冲突检测）
  let conflicts = 0;
  let total = 0;

  try {
    if (!dry) {
      const del = await pool.query(
        `delete from records_data where tenant_id = $1 and kind like 'legacy.%'`, [TENANT],
      );
      console.log(`清场：删除既有 legacy.* ${del.rowCount} 行（租户 ${TENANT}）`);
    }

    const rl = createInterface({ input: createReadStream(ndjson, 'utf-8'), crlfDelay: Infinity });
    let batch: Row[] = [];
    const flush = async (): Promise<void> => {
      if (batch.length === 0 || dry) { batch = []; return; }
      const client = await pool.connect();
      try {
        await client.query('begin');
        for (const r of batch) {
          await client.query(
            `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
             values ($1,$2,$3,$4::jsonb,1,now(),now())
             on conflict (tenant_id, kind, key) do update
               set doc = excluded.doc, version = records_data.version + 1, updated_at = now()`,
            [TENANT, r.kind, r.key, JSON.stringify(r.doc)],
          );
        }
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw e;
      } finally {
        client.release();
      }
      batch = [];
    };

    for await (const line of rl) {
      if (line.trim() === '') continue;
      const r = JSON.parse(line) as Row;
      const id = `${r.kind}|${r.key}`;
      if (keys.has(id)) conflicts += 1;
      keys.add(id);
      seen.set(r.kind, (seen.get(r.kind) ?? 0) + 1);
      total += 1;
      batch.push(r);
      if (batch.length >= 500) await flush();
    }
    await flush();

    // ── 自检：逐表行数与 manifest 对齐；主键冲突必须为 0（否则会静默覆盖丢数据）──
    const errs: string[] = [];
    let expectedTotal = 0;
    for (const [table, rows] of expectByTable) {
      expectedTotal += rows;
      const got = seen.get(`legacy.${table}`) ?? 0;
      if (got !== rows) errs.push(`${table}: ${got} != ${rows}`);
    }
    if (total !== expectedTotal) errs.push(`总行数 ${total} != ${expectedTotal}`);
    if (conflicts > 0) errs.push(`主键冲突 ${conflicts} 行（同名 key 被覆盖，需改 PRIMARY_KEY）`);

    console.log(`灌入 ${total} 行 / ${seen.size} 个 kind（${dry ? 'DRY-RUN 未写库' : `租户 ${TENANT}`}）`);
    for (const [kind, n] of [...seen.entries()].sort()) {
      const t = kind.replace(/^legacy\./, '');
      console.log(`  ${t.padEnd(26)} ${String(n).padStart(6)} 行`);
    }

    if (!dry) {
      const cnt = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id = $1 and kind like 'legacy.%'`, [TENANT],
      );
      const kinds = await pool.query<{ c: string }>(
        `select count(distinct kind)::text c from records_data where tenant_id = $1 and kind like 'legacy.%'`, [TENANT],
      );
      console.log(`库内复核：${cnt.rows[0]?.c} 行 / ${kinds.rows[0]?.c} 个 legacy kind`);
      if (Number(cnt.rows[0]?.c) !== total) errs.push(`库内行数 ${cnt.rows[0]?.c} != 灌入 ${total}`);
    }

    console.log('自检：' + (errs.length === 0 ? '✓ 通过（逐表行数 = manifest，无主键冲突）' : '✗ ' + errs.join('；')));
    if (errs.length > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main().catch((e: unknown) => {
  console.error(`✗ 灌数失败：${(e as Error)?.message ?? String(e)}`);
  process.exit(1);
});
