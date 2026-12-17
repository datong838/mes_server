/**
 * handler-contract.test.ts —— M2 收口门禁：**每个已注册 handler 的行为必须在契约内**。
 *
 * 为什么需要（M2 收口教训 2026-11-29）：
 *  - preload 只 import 不调用，139/139 全绿却藏着 16 条行为错误；
 *  - 其中 11 条是**静默假成功**（201 返回 `{service:{deps:{}}}`）；
 *  - 122 条真可打、13 条需接库、3 条幽灵——四个数字原先被埋在一个「139/139」里。
 *
 * 本测试把「136 条逐条真打」固化进流水线，任一条退化就红：
 *   ① 需接库 13 条 → 501 + NEEDS_REPOSITORY（不许 500、不许假 2xx）
 *   ② 其余 123 条 → 状态码 ∈ 4xx/2xx 白名单，code 非空，body 不得是装配对象
 *   ③ 全量 → 零 500
 *   ④ 3 条幽灵 handler → 404 NOT_FOUND（路由表本来就没有）
 *   ⑤ REST 前缀 → 取最长命中
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { loadRouteTable, type RouteTable } from './router.js';
import { createApiServer, type ApiServer } from './server.js';
import { createRegistry, type Registry } from './registry.js';

const HERE = join(process.cwd(), 'src', 'http');
const SERVER_ROOT = process.cwd();
const CLOUD_ROOT = join(SERVER_ROOT, '..');
const CONTRACTS = join(CLOUD_ROOT, 'contracts', 'schemas');

interface Probe { apiId: string; method: string; status: number; code: string; body: unknown }

let api: ApiServer;
let base: string;
let table: RouteTable;
let registry: Registry;
let probes: Probe[] = [];
let needsRepoIds: string[] = [];
let orphanIds: string[] = [];

/** 装配对象特征键：出现即说明工厂产物泄漏成了「业务结果」。 */
const ASSEMBLY_KEYS = ['service', 'repository', 'deps', 'repo'] as const;

function looksLikeAssembly(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const o = body as Record<string, unknown>;
  if ('ok' in o) return false;
  const keys = Object.keys(o);
  if (keys.length === 0) return true; // {} 空实例
  return keys.every((k) => (ASSEMBLY_KEYS as readonly string[]).includes(k));
}

beforeAll(async () => {
  table = loadRouteTable(CONTRACTS, join(HERE, 'rest-map.json'), join(CLOUD_ROOT, 'contracts', 'INDEX.json'));
  registry = createRegistry({ manifestPath: join(HERE, 'handler-manifest.json'), baseDir: SERVER_ROOT });
  const pre = await registry.preload();
  api = createApiServer({ table, handlers: registry, contractsDir: CONTRACTS, port: 0 });
  const port = await api.listen(0);
  base = `http://127.0.0.1:${port}`;

  needsRepoIds = registry.needsRepositoryIds();
  orphanIds = registry.apiIds().filter((id) => !table.contract.has(id));

  // 打全部「manifest 有条目」的契约 api。
  // 2026-12-14：141 = manifest（144 条，全部有 entry）∩ 契约表（594 条）实测结果；
  // 原写 136 是 12-12 快照前的数，快照里新增了 5 条命令但常量没跟，门禁因此在 HEAD 就红。
  const manifest = JSON.parse(readFileSync(join(HERE, 'handler-manifest.json'), 'utf8')) as {
    entries: Array<{ apiId: string; needsRepository?: boolean; entry: string | null }>;
  };
  const targets = manifest.entries
    .filter((e) => e.entry && table.contract.has(e.apiId))
    .map((e) => e.apiId);

  for (const apiId of targets) {
    const route = table.contract.get(apiId)!;
    const init: RequestInit = { method: route.method };
    if (route.method === 'POST') {
      init.headers = { 'content-type': 'application/json' };
      init.body = '{}';
    }
    const res = await fetch(`${base}/api/cmd/${apiId}`, init);
    const text = await res.text();
    let code = '';
    let body: unknown = null;
    try {
      body = JSON.parse(text);
      const o = body as Record<string, unknown>;
      code = String(o.code ?? (o.ok === true ? 'OK' : 'NO_CODE'));
    } catch { code = 'NON_JSON'; }
    probes.push({ apiId, method: route.method, status: res.status, code, body });
  }
  expect(probes.length).toBe(141);
});

afterAll(async () => {
  await api.close();
});

describe('门禁① 需接库（清单驱动，不写死数量）', () => {
  it('清单与 needs-repository.json 逐条一致且数量与清单 count 相符', () => {
    const curated = JSON.parse(readFileSync(join(HERE, 'needs-repository.json'), 'utf8')) as {
      ids: string[];
      count?: number;
    };
    expect(needsRepoIds).toEqual([...curated.ids].sort());
    // 数量取自清单自身（2026-11-29：manifest 打分修正后 43→44，写死会烂）
    expect(needsRepoIds.length).toBe(curated.count ?? curated.ids.length);
  });

  it('全部返 501 NEEDS_REPOSITORY（不 500、不假 2xx）', () => {
    const rows = probes.filter((p) => needsRepoIds.includes(p.apiId));
    expect(rows.length).toBe(needsRepoIds.length);
    for (const r of rows) {
      expect(r.status, `${r.apiId} 应 501`).toBe(501);
      expect(r.code, `${r.apiId} code`).toBe('NEEDS_REPOSITORY');
    }
  });
});

describe('门禁② 其余条目可打', () => {
  const allowed = new Set([200, 201, 400, 401, 403, 404, 409, 422]);

  it('状态码全部落在白名单内', () => {
    const rows = probes.filter((p) => !needsRepoIds.includes(p.apiId));
    expect(rows.length).toBe(probes.length - needsRepoIds.length);
    const bad = rows.filter((r) => !allowed.has(r.status));
    expect(bad.map((r) => `${r.apiId}→${r.status}`)).toEqual([]);
  });

  it('业务码非空（不许 NO_CODE / NON_JSON）', () => {
    const bad = probes.filter((p) => !needsRepoIds.includes(p.apiId) && (!p.code || p.code === 'NO_CODE' || p.code === 'NON_JSON'));
    expect(bad.map((r) => `${r.apiId}→${r.code}`)).toEqual([]);
  });

  it('响应体不得是工厂装配对象', () => {
    const bad = probes.filter((p) => !needsRepoIds.includes(p.apiId) && looksLikeAssembly(p.body));
    expect(bad.map((r) => `${r.apiId}→${JSON.stringify(r.body)?.slice(0, 60)}`)).toEqual([]);
  });
});

describe('门禁③ 零 500', () => {
  it('全部 136 条无 500', () => {
    expect(probes.filter((p) => p.status === 500).map((p) => `${p.apiId}: ${p.code}`)).toEqual([]);
  });
});

describe('门禁④ 幽灵 handler', () => {
  it('3 条有实现无 schema 的 api 必须 404（路由表不存在）', () => {
    expect(orphanIds.sort()).toEqual(['mold.reinstateRetired', 'quality.exemptionBasis.detail', 'quality.exemptionBasis.list']);
  });

  it('实际请求也是 404 NOT_FOUND', async () => {
    for (const apiId of orphanIds) {
      const res = await fetch(`${base}/api/cmd/${apiId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status, apiId).toBe(404);
    }
  });
});

describe('门禁⑤ REST 最长前缀', () => {
  it('子路径命中自己的登记条目，不被父路径抢先', async () => {
    const res = await fetch(`${base}/api/tnet/admin/task-routes/r1`, { method: 'GET' });
    expect(res.status).toBe(404);
    const j = await res.json() as { code: string };
    // 只要不是 NOT_FOUND（表示命中了登记），且状态与父条目一致
    expect(['NO_CONTRACT', 'NOT_MAPPED_REST']).toContain(j.code);
  });
});
