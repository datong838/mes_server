/**
 * smoke.test.ts —— M2 步 4：真起服真 HTTP 的六形态冒烟（进 vitest，进流水线）。
 *
 * 为什么必须进流水线（评审验收洞 2）：http 层是全系统唯一没有历史测试覆盖的
 * 代码，"927 全绿"里一条都不含它。手打 curl 是一次性动作，回归时没人重打。
 *
 * 覆盖（评审指定的 6 形态 + v5 补充）：
 *  1. 成功 201（合法 createDraft）
 *  2. 参数错 400（空 body，handler 内联校验拒）
 *  3. 幂等 409（同 idempotencyKey 连打两次）
 *  4. 未知 404 NOT_FOUND（路径不存在）
 *  5. 未实现 501（契约有、handler 无）
 *  6. 大 body 413
 *  附加：非 JSON 415、REST 两态（NO_CONTRACT / NOT_MAPPED_REST）、方法 405、
 *        回执条数 == 请求数、只绑 127.0.0.1。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRouteTable } from './router.js';
import { createApiServer, type ApiServer } from './server.js';
import { createRegistry } from './registry.js';

const HERE = join(process.cwd(), 'src', 'http');
const SERVER_ROOT = process.cwd();
const CLOUD_ROOT = join(SERVER_ROOT, '..');
const CONTRACTS = join(CLOUD_ROOT, 'contracts', 'schemas');

let api: ApiServer;
let base: string;
let requestCount = 0;

async function call(
  path: string, init?: { method?: string; body?: string; contentType?: string | null },
): Promise<{ status: number; json: Record<string, unknown> }> {
  requestCount += 1;
  const headers: Record<string, string> = {};
  if (init?.contentType !== null) headers['content-type'] = init?.contentType ?? 'application/json';
  const res = await fetch(base + path, {
    method: init?.method ?? 'POST',
    headers,
    body: init?.body,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON 响应 */ }
  return { status: res.status, json };
}

const validNoticeBody = JSON.stringify({
  schemaVersion: 'u21-delivery-notice.design.1',
  idempotencyKey: 'smoke-key-0001',
  policyRevisionId: '00000000-0000-4000-8000-000000000001',
  sourceContext: { source: 'manual', operatorId: 'op-1' },
  reason: 'smoke test',
  body: { title: 'smoke', content: 'hello' },
});

beforeAll(async () => {
  const table = loadRouteTable(CONTRACTS, join(HERE, 'rest-map.json'), join(CLOUD_ROOT, 'contracts', 'INDEX.json'));
  const registry = createRegistry({ manifestPath: join(HERE, 'handler-manifest.json'), baseDir: SERVER_ROOT });
  const pre = await registry.preload();
  // 无库模式：loaded + skipped 必须等于 manifest 总数；skipped 必须等于 needs-repository 清单
  // （2026-11-29：manifest 打分修正后清单 43→44，写死 96/43 会烂）
  const manifest = JSON.parse(readFileSync(join(HERE, 'handler-manifest.json'), 'utf8')) as {
    entries: unknown[];
  };
  const needs = JSON.parse(readFileSync(join(HERE, 'needs-repository.json'), 'utf8')) as {
    count?: number;
    ids: string[];
  };
  expect(pre.loaded + pre.skipped).toBe(manifest.entries.length);
  expect(pre.skipped).toBe(needs.count ?? needs.ids.length);
  expect(pre.failed).toEqual([]);
  api = createApiServer({ table, handlers: registry, contractsDir: CONTRACTS, port: 0 });
  const port = await api.listen(0);
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (api) await api.close();
});

describe('M2 HTTP smoke（六形态）', () => {
  it('1. 成功：合法 createDraft → 201', async () => {
    const r = await call('/api/cmd/delivery.notice.createDraft', { body: validNoticeBody });
    expect(r.status).toBe(201);
    expect(String(r.json.code ?? '')).not.toBe('HANDLER_SHAPE_INVALID');
  });

  it('2. 参数错：空 body → 400', async () => {
    const r = await call('/api/cmd/delivery.notice.createDraft', { body: '{}' });
    expect(r.status).toBe(400);
  });

  it('3. 幂等：同 idempotencyKey 同 body 再发 → 返回同一份回执（receiptId 相同）', async () => {
    // 收口修正：原断言 [200,201,409] 全放行，等于没验幂等。
    // 契约里 response.replayed 是 const:false，所以幂等只能靠「回执同一」来验。
    const body = JSON.stringify({ ...JSON.parse(validNoticeBody), idempotencyKey: 'smoke-idem-0002' });
    const a = await call('/api/cmd/delivery.notice.createDraft', { body });
    const b = await call('/api/cmd/delivery.notice.createDraft', { body });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.json.receiptId).toBe(a.json.receiptId);
    expect(b.json.snapshotId).toBe(a.json.snapshotId);
    expect(b.json.replayed).toBe(false); // 契约 const:false
  });

  it('4. 未知路径 → 404 NOT_FOUND', async () => {
    const r = await call('/api/cmd/no.such.api', { body: '{}' });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('NOT_FOUND');
  });

  it('5. 契约有 handler 无 → 501 NOT_IMPLEMENTED', async () => {
    // rule.approveDraft 在 594 契约内但确认已实现；换一个确定未实现的：
    const r = await call('/api/cmd/access.assignment.publishTerms', { body: '{}' });
    expect(r.status).toBe(501);
    expect(r.json.code).toBe('NOT_IMPLEMENTED');
  });

  it('6. 大 body → 413', async () => {
    const huge = JSON.stringify({ pad: 'x'.repeat(300 * 1024) });
    const r = await call('/api/cmd/delivery.notice.createDraft', { body: huge });
    expect(r.status).toBe(413);
  });
});

describe('M2 附加形态', () => {
  it('非 JSON content-type → 415', async () => {
    const r = await call('/api/cmd/delivery.notice.createDraft', { body: 'x', contentType: 'text/plain' });
    expect(r.status).toBe(415);
  });

  it('REST 孤儿 → 404 NO_CONTRACT', async () => {
    const r = await call('/api/tnet/actual-observation', { method: 'GET' });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('NO_CONTRACT');
  });

  it('REST 域在契约、映射待 M4 → 404 NOT_MAPPED_REST', async () => {
    const r = await call('/api/tnet/delivery/risk-drafts', { method: 'GET' });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('NOT_MAPPED_REST');
  });

  it('方法不符：query 用 POST → 405', async () => {
    const r = await call('/api/cmd/quality.consumerSelection.get', { method: 'POST', body: '{}' });
    expect(r.status).toBe(405);
  });

  it('回执对账：ledger 条数 == 请求数（含 4xx/5xx）', async () => {
    // 注意：beforeAll 起服后到此刻的请求全部计入
    expect(api.ledger.entries.length + api.ledger.dropped).toBe(requestCount);
  });
});
