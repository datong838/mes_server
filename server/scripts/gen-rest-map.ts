#!/usr/bin/env tsx
/**
 * gen-rest-map.ts —— 从前端源码机械生成 REST 登记表（M2 步 1，2026-11-29）。
 *
 * 为什么用脚本：149 个 tnet 路径散落在 382 个 .tsx 里，人工抄必漏；
 * 而这张表是 M4 契约差异对照表的**机器可读输入**——错一条，M4 就多一个现场 404。
 *
 * 产出 src/http/rest-map.json：
 *   { method: 'UNKNOWN', tnetPath, apiId: null, status: 'NO_CONTRACT' | 'NOT_MAPPED_REST' }
 *   - NO_CONTRACT：一级路径的域在契约 82 域里都找不到（前端第三方言孤儿）
 *   - NOT_MAPPED_REST：域在契约里，但 REST 路径语义待 M4 人工映射（M2 零映射，零可打）
 *   - method 一律 UNKNOWN：前端经 client.ts 通用封装发请求，method 由调用点传入，
 *     静态扫描无法可靠提取（v5 深自审③）。M4 映射时逐条补。
 *
 * 用法：
 *   tsx scripts/gen-rest-map.ts --front <renderer/src> --contracts <schemas dir> --out <json>
 *   然后在 CI/流水线里对比 generated 与 git 中的副本，不一致即漂移。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface RestEntry {
  method: 'UNKNOWN';
  tnetPath: string;
  apiId: string | null;
  status: 'NO_CONTRACT' | 'NOT_MAPPED_REST';
}

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else if (name.endsWith('.tsx') || name.endsWith('.ts')) acc.push(p);
  }
  return acc;
}

/** kebab-case → camelCase（前端 REST 一级段 → 契约域名的唯一机械规则）。 */
function camel(seg: string): string {
  return seg.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
}

const TNET_RE = /['"`]\/api\/tnet\/([a-z0-9/_-]+)/g;

function main(): void {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string): string => {
    const i = args.indexOf(k);
    return i >= 0 && args[i + 1] ? args[i + 1] : d;
  };
  const front = opt('--front', '../../client/renderer/src');
  const contracts = opt('--contracts', '../../cloud/contracts/schemas');
  const out = opt('--out', '../src/http/rest-map.json');

  const paths = new Set<string>();
  for (const file of walk(front)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(TNET_RE)) paths.add(m[1]);
  }

  const index = JSON.parse(readFileSync(join(contracts, 'INDEX.json'), 'utf8')) as {
    apis: Array<{ api_id: string }>;
  };
  const domains = new Set(index.apis.map((a) => a.api_id.split('.')[0]));

  const entries: RestEntry[] = [...paths].sort().map((p) => {
    const head = camel(p.split('/')[0]);
    return {
      method: 'UNKNOWN',
      tnetPath: p,
      apiId: null,
      status: domains.has(head) ? 'NOT_MAPPED_REST' : 'NO_CONTRACT',
    };
  });

  const payload = {
    // 声明：登记 ≠ 可用。M2 零人工映射，M4 在此表上逐条映射并翻绿。
    note: 'M2 REST 登记表（自动生成，勿手改）。全部 NOT_MAPPED/NO_CONTRACT，可打 0 条；M4 做语义映射。',
    generated_by: 'scripts/gen-rest-map.ts',
    total: entries.length,
    by_status: {
      NO_CONTRACT: entries.filter((e) => e.status === 'NO_CONTRACT').length,
      NOT_MAPPED_REST: entries.filter((e) => e.status === 'NOT_MAPPED_REST').length,
    },
    entries,
  };
  writeFileSync(out, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`✓ rest-map.json：${entries.length} 条（NO_CONTRACT ${payload.by_status.NO_CONTRACT} / NOT_MAPPED_REST ${payload.by_status.NOT_MAPPED_REST}）`);
}

main();
