/**
 * rest-alias.test.ts —— M4-1 REST 网关的回归门禁。
 *
 * 锁住五条行为（2026-11-29 起服实测过的）：
 *  ① 别名命中 + 后端有 handler → 不 404（无库模式下 501 也算"路由通了"）
 *  ② 别名命中但方法不对 → 405（不是 404/500）
 *  ③ 别名命中 + 后端无 handler → 501 NOT_IMPLEMENTED（绝不许 500）
 *  ④ 未别名 → 404 `no route`（不许静默 200）
 *  ⑤ 非 tnet 前缀 `/api/<domain>/<action>` 同样走别名
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { loadRouteTable } from './router.js';
import { createApiServer, type ApiServer } from './server.js';
import { createRegistry } from './registry.js';

const HERE = join(process.cwd(), 'src', 'http');
const SERVER_ROOT = process.cwd();
const CLOUD_ROOT = join(SERVER_ROOT, '..');
const CONTRACTS = join(CLOUD_ROOT, 'contracts', 'schemas');
const ALIAS = join(HERE, 'rest-alias.json');

let api: ApiServer;
let base: string;

async function call(method: string, path: string): Promise<{ status: number; code: string }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'POST' ? '{}' : undefined,
  });
  let code = '';
  try {
    const j = (await r.json()) as { code?: string };
    code = j.code ?? '';
  } catch {
    code = 'NON_JSON';
  }
  return { status: r.status, code };
}

beforeAll(async () => {
  const table = loadRouteTable(CONTRACTS, join(HERE, 'rest-map.json'), join(CLOUD_ROOT, 'contracts', 'INDEX.json'), ALIAS);
  // 不传 pgRepoDeps：需要接库的 handler 会显性 blocked（501），正好用来验"路由是否通了"
  const registry = createRegistry({ manifestPath: join(HERE, 'handler-manifest.json'), baseDir: SERVER_ROOT });
  await registry.preload();
  api = createApiServer({ table, handlers: registry, contractsDir: CONTRACTS, port: 0 });
  const port = await api.listen(0);
  base = `http://127.0.0.1:${port}`;
  // 2026-11-30：preload 已并行化（registry.ts 8 路），95 个 handler 从 ~40s 降到
  // 实测 0.68s（loaded=95 / skipped=44 / failed=0）。这里留 30s 是给慢机器与冷启动
  // 的余量，不再是"掩盖起服慢"——串行版本必须放宽到 180s 才能过。
}, 30_000);

afterAll(async () => {
  if (api) await api.close();
});

describe('门禁③ REST 网关（M4-1）', () => {
  it('别名命中且方法正确 → 不 404（无库模式为 501 NOT_IMPLEMENTED）', async () => {
    const r = await call('POST', '/api/tnet/purchase/adoptSupplierQuotation');
    expect(r.status, '别名命中后必须进契约路由').not.toBe(404);
    expect([200, 201, 400, 401, 403, 409, 422, 501]).toContain(r.status);
  });

  it('别名命中但方法不对 → 405 METHOD_NOT_ALLOWED', async () => {
    const r = await call('GET', '/api/tnet/purchase/adoptSupplierQuotation');
    expect(r.status).toBe(405);
    expect(r.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('别名命中但后端无 handler → 501（绝不许 500）', async () => {
    const r = await call('POST', '/api/tnet/output/createJob');
    expect(r.status).toBe(501);
    expect(r.code).toBe('NOT_IMPLEMENTED');
  });

  it('未别名 → 404 no route（不许静默 2xx）', async () => {
    const r = await call('GET', '/api/tnet/page/customerConfirm/list');
    expect(r.status).toBe(404);
    expect(r.code).toBe('NOT_FOUND');
  });

  it('非 tnet 前缀 /api/<domain>/<action> 同样走别名', async () => {
    const r = await call('GET', '/api/engineering/bomRevision/get');
    expect(r.status, '第二种前缀必须被识别').not.toBe(404);
    expect(r.code).toBe('NOT_IMPLEMENTED');
  });
});
