/**
 * request-context.test.ts —— M3 接线地基的可证伪验证（2026-11-29）。
 *
 * 防的假成功：
 *  1. ALS 只是摆设（handler 里读不到租户）→ 基础语义测试红
 *  2. 并发请求串租户（A 的租户写进 B）→ 并发隔离测试红（必须 await 交错才暴露）
 *  3. 无上下文静默兜底成某租户 → 显性失败测试红
 *  4. 真 HTTP 链上鉴权 principal 没铺进去 → 集成测试红
 */
import { afterAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { loadRouteTable } from './router.js';
import { createApiServer, type ApiServer, type HandlerResolver } from './server.js';
import {
  NoRequestContextError, currentPrincipal, currentTenantId,
  tenantIdGetter, withRequestContext,
} from './request-context.js';

const HERE = join(process.cwd(), 'src', 'http');
const SERVER_ROOT = process.cwd();
const CLOUD_ROOT = join(SERVER_ROOT, '..');
const CONTRACTS = join(CLOUD_ROOT, 'contracts', 'schemas');

describe('request-context · ALS 基础语义', () => {
  it('链内任意 await 深度能读到 principal 与 tenantId', async () => {
    const p = { credentialId: 'cred-1', tenantId: 'tenant-A' };
    await withRequestContext(p, async () => {
      expect(currentPrincipal()?.credentialId).toBe('cred-1');
      await Promise.resolve();
      expect(currentTenantId()).toBe('tenant-A');
      await new Promise((r) => setTimeout(r, 1));
      expect(currentTenantId()).toBe('tenant-A');
    });
  });

  it('嵌套 withRequestContext 以内层为准，退出后恢复外层', () => {
    withRequestContext({ credentialId: 'c1', tenantId: 'outer' }, () => {
      expect(currentTenantId()).toBe('outer');
      withRequestContext({ credentialId: 'c2', tenantId: 'inner' }, () => {
        expect(currentTenantId()).toBe('inner');
      });
      expect(currentTenantId()).toBe('outer');
    });
  });

  it('tenantIdGetter 是惰性读取：建 getter 后租户变化能反映', () => {
    const getter = tenantIdGetter();
    withRequestContext({ credentialId: 'c', tenantId: 'first' }, () => {
      expect(getter()).toBe('first');
    });
    withRequestContext({ credentialId: 'c', tenantId: 'second' }, () => {
      expect(getter()).toBe('second');
    });
  });
});

describe('request-context · 显性失败与并发隔离', () => {
  it('无上下文取租户抛 NoRequestContextError（不静默兜底）', () => {
    expect(() => currentTenantId()).toThrow(NoRequestContextError);
    try { currentTenantId(); } catch (e) {
      expect((e as NoRequestContextError).code).toBe('NO_REQUEST_CONTEXT');
    }
  });

  it('principal.tenantId 为空串也视为缺失，显性失败', () => {
    withRequestContext({ credentialId: 'c', tenantId: '' }, () => {
      expect(() => currentTenantId()).toThrow(NoRequestContextError);
    });
  });

  it('并发交错的两个链各读各的租户，不串库', async () => {
    const seen: string[] = [];
    const run = (tenant: string) => withRequestContext(
      { credentialId: `c-${tenant}`, tenantId: tenant },
      async () => {
        expect(currentTenantId()).toBe(tenant);
        await new Promise((r) => setTimeout(r, tenant === 'TA' ? 2 : 1));
        seen.push(currentTenantId());
      },
    );
    await Promise.all([run('TA'), run('TB')]);
    expect(seen.sort()).toEqual(['TA', 'TB']);
  });
});

describe('request-context · 真 HTTP 集成', () => {
  let api: ApiServer | undefined;
  afterAll(async () => { if (api) await api.close(); });

  it('鉴权 principal 铺进 handler；body 里的 tenantId 被忽略', async () => {
    const table = loadRouteTable(CONTRACTS, join(HERE, 'rest-map.json'), join(CLOUD_ROOT, 'contracts', 'INDEX.json'));
    // 找一条真实的 command 路由，用一个把租户回显的 stub handler 顶替。
    const route = [...table.contract.values()].find((r) => r.kind === 'command');
    expect(route).toBeDefined();
    const apiId = route!.apiId;
    const resolver: HandlerResolver = {
      resolve: () => async (input: unknown) => ({
        ok: true,
        result: {
          tenantFromContext: currentTenantId(),
          tenantFromBody: (input as { tenantId?: string })?.tenantId,
        },
      }),
      unavailable: () => undefined,
    };
    api = createApiServer({
      table, handlers: resolver, contractsDir: CONTRACTS, port: 0,
      authorize: async () => ({ ok: true, principal: { credentialId: 'cred-http', tenantId: 'tenant-SESSION' } }),
    });
    const port = await api.listen(0);
    const res = await fetch(`http://127.0.0.1:${port}/api/cmd/${apiId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: 'tenant-FORGED' }),
    });
    const json = await res.json() as Record<string, unknown>;
    expect(json['tenantFromContext']).toBe('tenant-SESSION');
    expect(json['tenantFromBody']).toBe('tenant-FORGED'); // body 原样回显，但 handler 用的是上下文那个
    expect(json['tenantFromContext']).not.toBe(json['tenantFromBody']);
  });

  it('未配置鉴权时 handler 读租户仍显性失败（无 principal 不兜底）', async () => {
    const table = loadRouteTable(CONTRACTS, join(HERE, 'rest-map.json'), join(CLOUD_ROOT, 'contracts', 'INDEX.json'));
    const route = [...table.contract.values()].find((r) => r.kind === 'command');
    const resolver: HandlerResolver = {
      resolve: () => async () => ({ ok: true, tenant: currentTenantId() }),
      unavailable: () => undefined,
    };
    const local = createApiServer({ table, handlers: resolver, contractsDir: CONTRACTS, port: 0 });
    const port = await local.listen(0);
    const res = await fetch(`http://127.0.0.1:${port}/api/cmd/${route!.apiId}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    // M4-映射 §8.5 定版：无租户上下文语义是 401（没凭证），不是 500（实现崩了）。
    // 旧断言 500 把缺陷固化成了"预期行为"，联调时会被误读成服务故障。
    expect(res.status).toBe(401);
    const json = await res.json() as Record<string, unknown>;
    expect(json['code']).toBe('NO_REQUEST_CONTEXT');
    await local.close();
  });
});
