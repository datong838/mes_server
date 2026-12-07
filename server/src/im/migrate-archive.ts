/**
 * im/migrate-archive.ts —— 存档库建表与状态查看（运维入口）。
 *
 * 用法：
 *   cd cloud/server
 *   MES_DATABASE_URL=postgres://... IM_TENANT_ID=<tenant> IM_ARCHIVE_GROUPS=g1,g2 \
 *     node_modules/.bin/tsx src/im/migrate-archive.ts
 *
 * 做的事：建 im_archive_message（含租户分区）→ 打印各群条数与 SEQ 区间。
 * 幂等，可反复跑；不写任何业务数据。
 */
import { Pool } from 'pg';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface ArchiveSqlModule {
  ensureArchiveSchema(pool: unknown, tenantId: string): Promise<void>;
  PgArchiveStore: new (pool: unknown, sdkAppId: string) => {
    stats(tenantId: string, groupId?: string): Promise<{ rows: number; minSeq: number; maxSeq: number }>;
    listGroups(tenantId: string): Promise<string[]>;
  };
}

async function loadModule(cloudRoot: string): Promise<ArchiveSqlModule> {
  const candidates = ['im/archive/store/sql.ts', 'im/archive/store/sql.js', 'im/dist/archive/store/sql.js'];
  const problems: string[] = [];
  for (const rel of candidates) {
    try {
      return (await import(pathToFileURL(join(cloudRoot, rel)).href)) as ArchiveSqlModule;
    } catch (error) {
      problems.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`无法加载 cloud/im 存档模块：${problems.join(' | ')}`);
}

async function main(): Promise<void> {
  const url = process.env.MES_DATABASE_URL ?? process.env.DATABASE_URL;
  const tenantId = process.env.IM_TENANT_ID ?? process.env.MES_TENANT_ID ?? '';
  if (!url) {
    console.error('缺少 MES_DATABASE_URL / DATABASE_URL');
    process.exitCode = 1;
    return;
  }
  if (!tenantId) {
    console.error('缺少 IM_TENANT_ID / MES_TENANT_ID');
    process.exitCode = 1;
    return;
  }

  const cloudRoot = process.env.IM_CLOUD_ROOT ?? join(process.cwd(), '..');
  const mod = await loadModule(cloudRoot);

  const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000 });
  try {
    await mod.ensureArchiveSchema(pool, tenantId);
    console.log(`✓ 表与分区就绪：tenant=${tenantId}`);

    const store = new mod.PgArchiveStore(pool, String(process.env.IM_SDKAPPID ?? ''));
    const configured = (process.env.IM_ARCHIVE_GROUPS ?? '')
      .split(',')
      .map((g) => g.trim())
      .filter((g) => g.length > 0);
    const groups = configured.length > 0 ? configured : await store.listGroups(tenantId);

    if (groups.length === 0) {
      console.log('（该租户暂无已存档的群；用 IM_ARCHIVE_GROUPS 指定待拉取的群）');
    }
    for (const groupId of groups) {
      const s = await store.stats(tenantId, groupId);
      console.log(`  ${groupId}: ${s.rows} 条，SEQ ${s.minSeq}..${s.maxSeq}`);
    }
    const total = await store.stats(tenantId);
    console.log(`合计：${total.rows} 条（SEQ ${total.minSeq}..${total.maxSeq}）`);
  } finally {
    await pool.end();
  }
}

void main();
