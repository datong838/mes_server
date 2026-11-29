/**
 * index.ts —— M2 入口：起服 + 预加载 + 启动自检（2026-11-29）。
 *
 * 启动自检（任一失败即 exit 1，不带病起服）：
 *  1. 路由表：契约 594 条（不是 605——11 条幽灵 api 无 schema，见 M2 v5）
 *  2. REST 登记 239 条（M2 全部 NOT_MAPPED/NO_CONTRACT，可打 0 条）
 *  3. handler manifest 139 条，preload 失败数必须为 0
 *
 * 用法：
 *   tsx src/index.ts [--port 8080]
 *   只绑 127.0.0.1（M2 无鉴权，绑定范围不可放宽）
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRouteTable } from './http/router.js';
import { createApiServer } from './http/server.js';
import { createRegistry } from './http/registry.js';

const HERE = dirname(fileURLToPath(import.meta.url)); // .../src/http
const SERVER_ROOT = join(HERE, '..');                 // .../server（index.ts 在 src/ 根）
const CLOUD_ROOT = join(SERVER_ROOT, '..');           // .../cloud

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const port = Number(arg('--port', '8080'));
  const contractsDir = join(CLOUD_ROOT, 'contracts', 'schemas');
  const designIndex = join(CLOUD_ROOT, 'contracts', 'INDEX.json');
  const restMap = join(HERE, 'http', 'rest-map.json');
  const manifest = join(HERE, 'http', 'handler-manifest.json');

  const table = loadRouteTable(contractsDir, restMap, designIndex);
  const registry = createRegistry({ manifestPath: manifest, baseDir: SERVER_ROOT });
  const pre = await registry.preload();

  // ── 启动自检 ────────────────────────────────────────────────
  const problems: string[] = [];
  if (table.stats.contract !== 594) problems.push(`契约路由 ${table.stats.contract} ≠ 594`);
  if (table.ghostApiIds.length !== 11) problems.push(`幽灵 api ${table.ghostApiIds.length} ≠ 11`);
  if (table.stats.rest !== 239) problems.push(`REST 登记 ${table.stats.rest} ≠ 239`);
  if (pre.loaded !== 139) problems.push(`handler 预加载 ${pre.loaded}/139`);
  if (pre.failed.length > 0) problems.push(`预加载失败 ${pre.failed.length}: ${pre.failed.slice(0, 3).map((f: { apiId: string }) => f.apiId).join(',')}`);

  console.log('== M2 后端成活自检 ==');
  console.log(`契约路由: ${table.stats.contract}（command ${table.stats.command} / query ${table.stats.query}）`);
  console.log(`幽灵 api（设计库有 schema 无）: ${table.ghostApiIds.length}`);
  console.log(`REST 登记: ${table.stats.rest}（NO_CONTRACT ${table.stats.restNoContract} / NOT_MAPPED_REST ${table.stats.restNotMapped}，可打 0 条）`);
  console.log(`handler 预加载: ${pre.loaded}/139`);
  for (const f of pre.failed.slice(0, 5)) console.log(`  ✗ ${f.apiId}: ${f.error}`);
  if (problems.length > 0) {
    for (const p of problems) console.error(`✗ ${p}`);
    process.exitCode = 1;
    return;
  }

  const api = createApiServer({ table, handlers: registry, contractsDir, port });
  const actual = await api.listen(port);
  console.log(`\n✓ 监听 http://127.0.0.1:${actual}（只绑本地；M2 无鉴权）`);
  console.log(`  契约入口：POST/GET /api/cmd/<api_id>（594 条，139 可打，455 返 501）`);
  console.log(`  REST 入口：/api/tnet/*（239 条全部四态错误，M4 映射后翻绿）`);
}

void main();
