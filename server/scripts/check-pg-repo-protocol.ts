#!/usr/bin/env tsx
/**
 * check-pg-repo-protocol.ts —— 装配协议校验（开跑前 + 每波末都可跑）。
 *
 * 查两件事：
 *   ① 43 条需接库的 requiredDeps，能否被「registry 注入 / PgRepo 提供」完整覆盖；
 *      出现 unclassified = 装配漏洞（handler 运行到就是 undefined）。
 *   ② 已产出的 `<api>.pg-repo.ts` 是否符合命名与导出约定（未产出的跳过）。
 *
 * 用法：tsx scripts/check-pg-repo-protocol.ts
 * 退出码：有 unclassified 或协议不符 → 1
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkDepsCoverage, pgRepoExportName, pgRepoPathsFromHandler,
} from '../src/db/pg-repo.contract.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..');
const MANIFEST = join(SERVER, 'src', 'http', 'handler-manifest.json');
const NEEDS = join(SERVER, 'src', 'http', 'needs-repository.json');

interface Entry { apiId: string; file: string; needsRepository?: boolean }

function main(): void {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { entries: Entry[] };
  const needs = JSON.parse(readFileSync(NEEDS, 'utf8')) as {
    by_deps: Array<{ apiId: string; depsType: string | null; requiredDeps: string[] }>;
  };
  const fileOf = new Map(manifest.entries.map((e) => [e.apiId, e.file]));

  let bad = 0;

  // ── ① deps 覆盖 ─────────────────────────────────────────
  console.log('== ① deps 覆盖检查（43 条需接库）==');
  const unclassifiedAll: Array<{ apiId: string; keys: string[] }> = [];
  for (const d of needs.by_deps) {
    const cov = checkDepsCoverage(d.requiredDeps);
    if (cov.unclassified.length > 0) {
      unclassifiedAll.push({ apiId: d.apiId, keys: cov.unclassified });
      console.log(`  ✗ ${d.apiId} 未分类键: ${cov.unclassified.join(', ')}（deps 类型 ${d.depsType}）`);
    }
  }
  if (unclassifiedAll.length === 0) {
    console.log(`  ✓ ${needs.by_deps.length} 条全部覆盖（注入类 + 存储类）`);
  } else {
    bad += unclassifiedAll.length;
  }

  // ── ② 已产出的 pg-repo 是否合规 ─────────────────────────
  console.log('\n== ② pg-repo 产物协议 ==');
  let produced = 0;
  for (const d of needs.by_deps) {
    const f = fileOf.get(d.apiId);
    if (!f) continue;
    const rel = f.replace(/^src\//, '').endsWith('.handler.ts') ? f : f;
    const paths = pgRepoPathsFromHandler(join(SERVER, rel));
    if (!existsSync(paths.ts)) continue;
    produced += 1;
    const src = readFileSync(paths.ts, 'utf8');
    const expect = pgRepoExportName(d.apiId);
    if (!new RegExp(`export\\s+(?:const|function)\\s+${expect}\\b`).test(src)) {
      console.log(`  ✗ ${d.apiId} 缺少约定导出 ${expect}`);
      bad += 1;
    } else {
      console.log(`  ✓ ${d.apiId} → ${expect}`);
    }
  }
  if (produced === 0) console.log('  （尚未产出任何 pg-repo，跳过）');

  console.log(bad === 0 ? '\n协议校验通过' : `\n协议校验失败：${bad} 项`);
  process.exit(bad === 0 ? 0 : 1);
}

main();
