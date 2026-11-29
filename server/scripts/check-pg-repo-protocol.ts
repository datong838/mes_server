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
    const problems: string[] = [];

    // ②-1 约定导出名（registry 按它查找）
    if (!new RegExp(`export\\s+(?:const|function)\\s+${expect}\\b`).test(src)) {
      problems.push(`缺少约定导出 ${expect}`);
    }

    // ②-2 必须经协议类型约束（definePgRepo / PgRepoFactory），否则「实现是否满足
    //       handler 的 repo 接口」只能等运行时才发现
    if (!/definePgRepo\s*<|PgRepoFactory\s*</.test(src)) {
      problems.push('未使用 definePgRepo<T>() / PgRepoFactory<T> 做类型约束');
    }

    // ②-3 不得自建连接池：pool 必须由 deps 传入（分片路由决定连哪个库）
    if (/new\s+Pool\s*\(/.test(src)) {
      problems.push('自建了 Pool（必须用 deps.pool，否则绕过分片路由）');
    }

    // ②-4 聚合提交必须用 withTx：出现多写却无事务，会留下半成功状态
    if (/\b(commit|apply)/i.test(d.apiId) && !/withTx\s*\(/.test(src)) {
      // 仅提示，不判失败：是否多写要看实现；由卡级验收把关
      console.log(`  ~ ${d.apiId} 建议用 withTx 包事务（多写场景）`);
    }

    if (problems.length > 0) {
      console.log(`  ✗ ${d.apiId}: ${problems.join('；')}`);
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
