#!/usr/bin/env tsx
/**
 * verify-m3.ts —— M3 波末验收（v-01）。**全部真实调用，零 mock**。
 *
 * 设计原则（2026-11-29 用户红线：不许假成功）
 *   1) 起**真进程**（spawn tsx src/index.ts），就绪判据取它自己 stdout 的
 *      `✓ 监听 http://127.0.0.1:`（本服务**没有 health 端点**，别轮询）。
 *   2) 走**真鉴权**（造一条真凭据 → POST /api/auth/login → 拿真 token）。
 *   3) 打**真 HTTP**（43 条曾 501 的 API 逐条打），断言"不再 501、也没 500"。
 *   4) 查**真 PG**（records_data 真行），断言 CAS 版本推进与写后读回同键同字段。
 *   5) 持久性用**真 SIGKILL + 真重启**，重启后读回 + 幂等重放。
 *   6) 路由层（栅栏/epoch）不重造，直接跑**已有的真库门禁** router.test.ts。
 *   7) 三库差分跑**已有的** check-db-parity.ts。
 *
 * 退出码：任一 FAIL → 1（**先打印明细再 exit**）；全过 → 打印 M3-VERIFY-PASS 且 0。
 *
 * 用法：tsx scripts/verify-m3.ts
 *   env: MES_TEST_DATABASE_URL（测试分片库，默认 mes_shard_01_test）
 *        CONTROL_DATABASE_URL（控制面库，默认 mrpmes）
 *        PORT（默认 18200，起服与探测同一个值）
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';

// ── 常量（全部来自代码真相，不猜）──────────────────────────────
const PORT = Number(process.env.PORT ?? 18200);
const BASE = `http://127.0.0.1:${PORT}`; // 起服端口 == 探测端口（同源，不许两处不同值）
const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const CONTROL = process.env.CONTROL_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mrpmes';
/** 测试租户：测试库 auth.tenant 与 records_data 里都已存在（UUID 字面量）。 */
const TENANT = '22222222-2222-4222-8222-222222222222';
/** 控制面已登记路由的租户（shard_control.tenant_route 现有行，只读用于路由断言）。 */
const ROUTED_TENANT = '11111111-1111-4111-8111-111111111111';
const CRED_USER = 'm3v';
const CRED_PASS = 'M3-Verify-2026';
const RULE_ID = '11111111-1111-4111-8111-111111111111';
const IDEMPOTENCY_KIND = 'idempotency:rule.credit.createDraft';

// ── 断言收集 ────────────────────────────────────────────────────
type Row = [name: string, ok: boolean, detail: string];
const rows: Row[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  rows.push([name, ok, detail]);
  console.log(`  ${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

// ── 起服（真进程）──────────────────────────────────────────────
interface Started {
  proc: ChildProcess;
  ready: Promise<void>;
  logs: () => string;
}

function startServer(): Started {
  // detached: true —— `npx tsx` 会 fork 出真正的 node 子进程，杀父进程不杀子进程
  // 会导致端口仍被占用（重启 EADDRINUSE，2026-11-29 实测）。用进程组一起杀。
  const proc = spawn('npx', ['tsx', 'src/index.ts', '--port', String(PORT)], {
    cwd: process.cwd(),
    env: { ...process.env, MES_DATABASE_URL: DB, AUTH_MODE: 'on', PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let buf = '';
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`起服 90s 未就绪；输出尾部：${buf.slice(-600)}`)), 90_000);
    const onData = (d: Buffer): void => {
      buf += d.toString();
      // 唯一就绪判据：服务自己打印的监听行（无 health 端点）
      if (buf.includes('✓ 监听 http://127.0.0.1:')) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.once('exit', (code) => {
      if (!buf.includes('✓ 监听 http://127.0.0.1:')) {
        clearTimeout(timer);
        reject(new Error(`起服进程退出 code=${code}；输出尾部：${buf.slice(-600)}`));
      }
    });
  });
  return { proc, ready, logs: () => buf };
}

/** 端口是否仍被监听（true=还有人占）。 */
async function portBusy(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => { s.destroy(); resolve(false); });
    setTimeout(() => { s.destroy(); resolve(false); }, 1000);
  });
}

async function waitPortFree(port: number, timeoutMs = 15_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!(await portBusy(port))) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function stopServer(s: Started | null, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (!s) return;
  if (s.proc.exitCode !== null && s.proc.signalCode !== null) {
    await waitPortFree(PORT, 5000);
    return;
  }
  const pid = s.proc.pid;
  await new Promise<void>((resolve) => {
    s.proc.once('exit', () => resolve());
    try {
      // 杀整个进程组（npx → tsx → node），否则子进程仍占端口
      if (pid !== undefined) process.kill(-pid, signal);
      else s.proc.kill(signal);
    } catch {
      try { s.proc.kill(signal); } catch { /* 已退出 */ }
      resolve();
    }
    setTimeout(resolve, 4000);
  });
  await waitPortFree(PORT, 15_000);
}

// ── HTTP 小工具 ────────────────────────────────────────────────
interface CallResult {
  status: number;
  body: any;
}

async function post(path: string, body: unknown, token?: string): Promise<CallResult> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== undefined) headers['authorization'] = `Bearer ${token}`;
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  let parsed: any = null;
  const text = await r.text();
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = { _raw: text.slice(0, 300) };
  }
  return { status: r.status, body: parsed };
}

/** 响应体可能被包在 data 里（normalizeResult 两种形态都可能），取最深的那份。 */
function payload(body: any): any {
  if (body === null || typeof body !== 'object') return body ?? {};
  return body.data ?? body;
}

function sqlIdent(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

// ── 主流程 ─────────────────────────────────────────────────────
async function main(): Promise<void> {
  console.log('=== M3 波末验收（真进程 / 真 HTTP / 真 PG，零 mock）===');
  console.log(`  测试库: ${DB.replace(/\/\/[^@]*@/, '//***@')}`);
  console.log(`  端口: ${PORT}（起服与探测同值）`);

  // ── A. 环境 ───────────────────────────────────────────────────
  const pool = new Pool({ connectionString: DB, max: 4 });
  const control = new Pool({ connectionString: CONTROL, max: 2 });
  let fencePool: Pool | null = null;
  let srv: Started | null = null;

  try {
    try {
      await pool.query('select 1');
      check('A1 测试库可连接', true, DB.split('/').pop() ?? '');
    } catch (e) {
      check('A1 测试库可连接', false, (e as Error).message.slice(0, 160));
      throw new Error('测试库不可用，后续断言无法进行');
    }

    // 清场（只动本脚本的测试租户 + 本脚本造的凭据，可重复跑）
    await pool.query('delete from records_data where tenant_id = $1 and kind in ($2, $3)',
      [TENANT, 'ruleDefinition', IDEMPOTENCY_KIND]);
    await pool.query('delete from auth.auth_credential where username = $1', [CRED_USER]);

    srv = startServer();
    try {
      await srv.ready;
      check('A2 起服就绪（真进程 + 服务自打印监听行）', true, BASE);
    } catch (e) {
      check('A2 起服就绪（真进程 + 服务自打印监听行）', false, (e as Error).message.slice(0, 240));
      throw new Error('起服失败，后续断言无法进行');
    }

    // ── 自检数字（读服务自己 stdout 的真实输出）────────────────
    const logs = srv.logs();
    const mReg = /handler: 注册 (\d+) \+ 需接库 (\d+) = (\d+)（manifest (\d+)）/.exec(logs);
    const mRoute = /可路由: (\d+)/.exec(logs);
    const registered = mReg ? Number(mReg[1]) : -1;
    const needsRepo = mReg ? Number(mReg[2]) : -1;
    const routeable = mRoute ? Number(mRoute[1]) : -1;
    check('A3 自检：需接库清零（needs-repository 清单全部接线的标志）', needsRepo === 0, `注册=${registered} 需接库=${needsRepo}`);
    check('A4 自检：可路由不回归', routeable >= 134, `可路由=${routeable}（M2 原有 93 + M3 接线清单全量）`);

    // ── B. 真鉴权 ─────────────────────────────────────────────────
    await pool.query(
      `insert into auth.auth_credential
         (credential_id, tenant_id, username, password_hash, role, status, failed_attempts, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, 'admin', 'active', 0, now(), now())`,
      [TENANT, CRED_USER, bcrypt.hashSync(CRED_PASS, 8)],
    );
    const login = await post('/api/auth/login', { username: CRED_USER, password: CRED_PASS });
    const token: string | undefined = payload(login.body)?.accessToken;
    check('B1 真鉴权登录拿到 token', typeof token === 'string' && token.length > 20,
      `status=${login.status}`);
    if (token === undefined) throw new Error('登录失败，后续断言无法进行');

    // ── C. 43 条曾 501 的 API 逐条真打 ───────────────────────────
    const needs = JSON.parse(
      await import('node:fs/promises').then((m) =>
        m.readFile('src/http/needs-repository.json', 'utf-8')),
    ) as { ids: string[] };
    const ids = needs.ids;
    const dist: Record<string, number> = {};
    const hardFail: string[] = [];
    const fiveOhOh: string[] = [];
    const unauth: string[] = [];
    for (const apiId of ids) {
      // 必须带真 token：不带 token 会得到 401，那样"无 501/500"会假通过（实测踩过）
      const r = await post(`/api/cmd/${apiId}`, {}, token);
      dist[r.status] = (dist[r.status] ?? 0) + 1;
      if (r.status === 501) hardFail.push(`${apiId}:501`);
      else if (r.status >= 500) fiveOhOh.push(`${apiId}:${r.status}`);
      else if (r.status === 401) unauth.push(`${apiId}:401`);
    }
    check(`C1 ${ids.length} 条曾 501 的 API 全部真可打（带真 token，无 501）`, hardFail.length === 0,
      hardFail.length > 0 ? `仍 501: ${hardFail.slice(0, 6).join(', ')}` : `状态分布 ${JSON.stringify(dist)}`);
    check('C2 无 500（接线后不崩）', fiveOhOh.length === 0,
      fiveOhOh.length > 0 ? fiveOhOh.slice(0, 6).join(', ') : '0 条 500');
    check('C3 无 401（真 token 已通过鉴权，排除"未鉴权也算可打"的假通过）', unauth.length === 0,
      unauth.length > 0 ? unauth.slice(0, 6).join(', ') : '0 条 401');

    // ── D. 完整业务链：真落库 + CAS + 写后读回 + 幂等 ───────────
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1, 'ruleDefinition', $2, $3::jsonb, 1, now(), now())
       on conflict (tenant_id, kind, key) do update
         set doc = excluded.doc, version = 1, updated_at = now()`,
      [TENANT, RULE_ID, JSON.stringify({
        id: RULE_ID, version: '1', rowVersion: '1', parameterFamily: 'credit',
        status: 'draft', name: 'M3 verify seed',
      })],
    );
    const idemKey = `m3-verify-${Date.now()}`;
    const body = {
      schemaVersion: 'u21-native-rule-authoring.2',
      idempotencyKey: idemKey,
      businessDate: '2026-11-29',
      reason: 'M3 波末验收（verify-m3.ts）',
      payload: {
        parameterFamily: 'credit',
        definition: { id: RULE_ID, expectedVersion: '1' },
        parameters: {
          currencyCode: 'CNY',
          limitAmount: '1000.00',
          aggregation: 'legal_entity',
          exposureBasis: 'confirmed_orders',
          paymentTermsDays: 30,
          exceptionMaximumDays: 7,
        },
        scope: { legalEntityIds: [TENANT] },
      },
    };
    const first = await post('/api/cmd/rule.credit.createDraft', body, token);
    const firstPayload = payload(first.body);
    // committedVersion 的真身在 receipt.affectedObjects[0].revisionRef（不是 receipt 顶层）
    const committed =
      firstPayload?.receipt?.affectedObjects?.[0]?.revisionRef?.committedVersion
      ?? firstPayload?.result?.receipt?.affectedObjects?.[0]?.revisionRef?.committedVersion
      ?? firstPayload?.receipt?.committedVersion;
    check('D1 createDraft 真落库（2xx + status=completed + CAS 版本 1→2）',
      first.status >= 200 && first.status < 300
        && firstPayload?.status === 'completed' && String(committed) === '2',
      `status=${first.status} phase=${firstPayload?.status} committedVersion=${String(committed)}`);

    const defRows = (await pool.query(
      'select key, version, doc from records_data where tenant_id = $1 and kind = $2 and key = $3',
      [TENANT, 'ruleDefinition', RULE_ID],
    )).rows;
    const docVer = defRows[0]?.doc?.version ?? defRows[0]?.doc?.rowVersion;
    check('D2 PG 真行：ruleDefinition 业务版本推进到 2', defRows.length === 1 && String(docVer) === '2',
      `行数=${defRows.length} doc.version=${String(docVer)} 行版本=${String(defRows[0]?.version)}`);

    // 写后读回：同键同字段（不许只验行数增加）
    const reread = defRows[0]?.doc ?? {};
    check('D3 写后读回同键同字段（parameterFamily/name 一致）',
      reread.parameterFamily === 'credit' && typeof reread.name === 'string',
      `parameterFamily=${String(reread.parameterFamily)} name=${String(reread.name)}`);

    const idemRows = (await pool.query(
      'select key, doc from records_data where tenant_id = $1 and kind = $2',
      [TENANT, IDEMPOTENCY_KIND],
    )).rows;
    check('D4 幂等记录已落库（idempotency kind 真有行）', idemRows.length >= 1,
      `行数=${idemRows.length}`);

    const replay = await post('/api/cmd/rule.credit.createDraft', body, token);
    const replayPayload = payload(replay.body);
    const firstReceiptId = firstPayload?.receipt?.receiptId ?? firstPayload?.receipt?.id;
    const replayReceiptId = replayPayload?.receipt?.receiptId ?? replayPayload?.receipt?.id;
    check('D5 同 idempotencyKey 重放 → replayed=true 且同一 receiptId',
      replayPayload?.receipt?.replayed === true
        && firstReceiptId !== undefined && firstReceiptId === replayReceiptId,
      `replayed=${String(replayPayload?.receipt?.replayed)} receiptId 同=${firstReceiptId === replayReceiptId}`);

    // ── E. 持久性（真 SIGKILL + 真重启）────────────────────────
    await stopServer(srv, 'SIGKILL');
    srv = null;
    const restarted = startServer();
    srv = restarted;
    try {
      await restarted.ready;
      check('E1 SIGKILL 后重启就绪', true, BASE);
    } catch (e) {
      check('E1 SIGKILL 后重启就绪', false, (e as Error).message.slice(0, 200));
      throw new Error('重启失败，后续断言无法进行');
    }
    const afterKill = (await pool.query(
      'select key, version, doc from records_data where tenant_id = $1 and kind = $2 and key = $3',
      [TENANT, 'ruleDefinition', RULE_ID],
    )).rows;
    check('E2 已提交记录 kill -9 后仍在（真持久，不是内存）', afterKill.length === 1,
      `行数=${afterKill.length} doc.version=${String(afterKill[0]?.doc?.version)}`);

    const replayAfter = await post('/api/cmd/rule.credit.createDraft', body, token);
    const replayAfterPayload = payload(replayAfter.body);
    check('E3 重启后重放仍 replayed=true（幂等记录也持久）',
      replayAfterPayload?.receipt?.replayed === true,
      `status=${replayAfter.status} replayed=${String(replayAfterPayload?.receipt?.replayed)}`);

    // ── F. 路由层真库门禁（复用已验测试，不重造）─────────────────
    const routerRun = spawnSync(
      'npx',
      ['vitest', 'run', 'src/db/router.test.ts', '--reporter=dot'],
      { cwd: process.cwd(), env: { ...process.env, MES_TEST_DATABASE_URL: DB }, encoding: 'utf-8' },
    );
    const routerOut = `${routerRun.stdout ?? ''}${routerRun.stderr ?? ''}`;
    const routerFails = /(\d+) failed/.exec(routerOut);
    check('F1 路由层真库门禁（7 错误码 + 栅栏不缓存）全绿',
      routerRun.status === 0 && (routerFails === null || Number(routerFails[1]) === 0),
      `exit=${String(routerRun.status)} ${routerFails ? `failed=${routerFails[1]}` : '0 failed'}`);

    // 只读正/负例：epoch 守卫真跑（不改任何状态）
    // 注意：栅栏表 tenant_write_fence 在**分片库内**（不在控制面），fenceFor 必须指向分片库。
    const { createRouteResolver, asExecutor, RouteResolveError } = await import('../src/db/router.js');
    const shardRow = (await control.query(
      `select host, port, db_name from shard_control.database_shard
        where shard_id = (select shard_id from shard_control.tenant_route
                           where tenant_id = $1 and is_primary = true limit 1)`,
      [ROUTED_TENANT],
    )).rows[0];
    const shardUrl = ((): string => {
      const u = new URL(CONTROL);
      u.hostname = String(shardRow.host);
      u.port = String(shardRow.port);
      u.pathname = `/${String(shardRow.db_name)}`;
      return u.toString();
    })();
    fencePool = new Pool({ connectionString: shardUrl, max: 1 });
    const resolver = createRouteResolver({
      control: asExecutor(control),
      fenceFor: () => asExecutor(fencePool as Pool),
      ttlMs: 0,
    });
    const route = await resolver.resolve({ tenantId: ROUTED_TENANT });
    check('F2 路由解析真返回分片与栅栏状态（只读）',
      typeof route.shardId === 'string' && typeof route.fenceState === 'string',
      `shard=${route.shardId} epoch=${route.routeEpoch} fence=${route.fenceState} writable=${String(route.writable)}`);
    let epochCode = '';
    try {
      await resolver.resolve({ tenantId: ROUTED_TENANT, expectedEpoch: route.routeEpoch + 99 });
    } catch (e) {
      epochCode = e instanceof RouteResolveError ? e.code : `NOT_ROUTE_ERROR:${(e as Error).name}`;
    }
    check('F3 expectedEpoch 不符 → EPOCH_MISMATCH（不返回截断数据）', epochCode === 'EPOCH_MISMATCH',
      `code=${epochCode}`);

    // ── G. 三库结构差分（复用已验脚本）──────────────────────────
    const parity = spawnSync('npx', ['tsx', 'scripts/check-db-parity.ts'],
      { cwd: process.cwd(), env: { ...process.env }, encoding: 'utf-8' });
    const parityOut = `${parity.stdout ?? ''}${parity.stderr ?? ''}`.trim();
    check('G1 三库结构差分（生产 vs 两测试库，逐条归因）通过', parity.status === 0,
      parity.status === 0 ? '无实质差异' : parityOut.split('\n').slice(-6).join(' | ').slice(0, 300));
  } finally {
    await stopServer(srv);
    // 清场：只删本脚本的测试数据
    try {
      await pool.query('delete from records_data where tenant_id = $1 and kind in ($2, $3)',
        [TENANT, 'ruleDefinition', IDEMPOTENCY_KIND]);
      await pool.query('delete from auth.auth_credential where username = $1', [CRED_USER]);
    } catch { /* 清场失败不影响结论 */ }
    await pool.end().catch(() => undefined);
    await control.end().catch(() => undefined);
    if (fencePool !== null) await (fencePool as Pool).end().catch(() => undefined);
  }

  // ── 汇总 ────────────────────────────────────────────────────
  const failed = rows.filter((r) => !r[1]);
  console.log('\n=== 汇总 ===');
  for (const [name, ok, detail] of rows) {
    if (!ok) console.log(`  ✗ ${name} :: ${detail}`);
  }
  console.log(`  通过 ${rows.length - failed.length}/${rows.length}`);
  if (failed.length > 0) {
    console.log(`M3-VERIFY-FAIL（${failed.length} 项未过）`);
    process.exit(1);
  }
  console.log('M3-VERIFY-PASS');
  process.exit(0);
}

void main().catch((e: unknown) => {
  console.error(`M3-VERIFY-FAIL（异常中止）：${(e as Error)?.message ?? String(e)}`);
  process.exit(1);
});
