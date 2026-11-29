#!/usr/bin/env tsx
/**
 * e2e-m4.ts —— M4 端到端门禁（真进程 / 真 HTTP / 真库，零 mock）。
 *
 * 为什么不用 Playwright：本机 pnpm 链接失败，装不上 @playwright/test（2026-11-29 实测）。
 * 但 M4 的核心风险不是"浏览器能不能渲染"，而是"**页面调用的端点是否真能打通并落库**"。
 * 本脚本覆盖后者：登录 → 三页各发真请求 → 各做一次真实变更 → 再查断言 → 查库核对。
 * UI 级 e2e（Playwright）待环境具备后补，判据已写在 M4 v2 §五。
 *
 * 用法：npx tsx scripts/e2e-m4.ts
 *   前置：PG 可连（默认 mes_shard_01_test）；脚本自己起服、造数、清场。
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';

const PORT = Number(process.env.E2E_PORT ?? 18250);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '22222222-2222-4222-8222-222222222222';
const USER = 'e2e';
const PASS = 'E2E-Pass-2026';

/**
 * 本脚本会写入/断言的全部 kind —— **清场与断言共用这一份**。
 * 2026-11-29 实测：新增页面后只清了旧的 3 个 kind，重跑时 syncTask 累积成 2 条、
 * duplicated 变 true、消息条数翻倍，两处断言假红。清单不共用就会反复踩。
 */
const E2E_KINDS = [
  'customerProjectDoc', 'warehouseReceivingLine', 'ruleDraft',
  'idempotency:page.customerConfirm.confirm', 'idempotency:page.ruleDrafts.create',
  'complaintMeasure', 'idempotency:page.complaintMeasures.create',
  'freightHandoff', 'idempotency:page.freightHandoff.submit',
  'energyShare', 'idempotency:page.energySharing.create',
  'syncTask', 'idempotency:page.deviceSync.submit',
  'shopObservation', 'idempotency:page.shopObservations.create',
  'conversation', 'conversationMessage', 'idempotency:page.conversations.send',
  'adminTaskRoute', 'reportTemplate', 'controlledOutput', 'idempotency:page.controlledOutputs.create',
  'settlementLine', 'invoiceLine', 'invoiceMatchResult',
  'actualObservation', 'idempotency:page.actualObservation.create',
  'approvalItem', 'idempotency:page.mobileApprovals.action',
] as const;

const rows: Array<[string, boolean, string]> = [];
function check(name: string, ok: boolean, detail = ''): void {
  rows.push([name, ok, detail]);
  console.log(`  ${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` :: ${detail}` : ''}`);
}

let srv: ChildProcess | null = null;
let logs = '';

function start(): Promise<void> {
  logs = '';
  srv = spawn('npx', ['tsx', 'src/index.ts', '--port', String(PORT)], {
    cwd: process.cwd(),
    env: { ...process.env, MES_DATABASE_URL: DB, AUTH_MODE: 'on', PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`起服 60s 未就绪：${logs.slice(-400)}`)), 60_000);
    const on = (d: Buffer): void => {
      logs += d.toString();
      if (logs.includes('✓ 监听 http://127.0.0.1:')) { clearTimeout(timer); resolve(); }
    };
    srv!.stdout?.on('data', on);
    srv!.stderr?.on('data', on);
    srv!.once('exit', (c) => {
      if (!logs.includes('✓ 监听')) { clearTimeout(timer); reject(new Error(`起服退出 ${c}`)); }
    });
  });
}

async function portFree(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const busy = await new Promise<boolean>((r) => {
      const s = createConnection({ host: '127.0.0.1', port: PORT });
      s.once('connect', () => { s.destroy(); r(true); });
      s.once('error', () => { s.destroy(); r(false); });
    });
    if (!busy) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function stop(): Promise<void> {
  if (srv?.pid !== undefined) {
    try { process.kill(-srv.pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
  srv = null;
  await portFree();
}

async function call(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(`${BASE}${path}`, {
    method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text.slice(0, 200) }; }
  return { status: r.status, json };
}

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: DB, max: 4 });
  try {
    // ── 造数（只动本脚本的测试租户）
    await pool.query('delete from records_data where tenant_id = $1 and kind = any($2)', [TENANT, E2E_KINDS]);
    await pool.query('delete from auth.auth_credential where username = $1', [USER]);
    await pool.query(
      `insert into auth.auth_credential
         (credential_id, tenant_id, username, password_hash, role, status, failed_attempts, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, 'admin', 'active', 0, now(), now())`,
      [TENANT, USER, bcrypt.hashSync(PASS, 8)],
    );
    const now = new Date().toISOString();
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,'customerProjectDoc','e2e-c1',$2::jsonb,1,now(),now()),
              ($1,'warehouseReceivingLine','e2e-l1',$3::jsonb,1,now(),now())`,
      [TENANT,
        JSON.stringify({ id: 'e2e-c1', customerCode: 'C9', projectCode: 'P9', docType: 'DRAWING', docNo: 'D9', version: '1', status: 'DRAFT', confirmedAt: null }),
        JSON.stringify({ id: 'e2e-l1', materialCode: 'M9', materialName: '钢', batchNo: 'B9', quantity: 5, unit: 'kg', supplier: 'S9', receivedAt: now, inspectionStatus: 'PENDING', version: 1 })],
    );
    // 第二批所需参考数据：报表模板、结算单与发票（金额不等以便验 diff）、待审批单
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at) values
         ($1,'reportTemplate','TPL-E2E',$2::jsonb,1,now(),now()),
         ($1,'settlementLine','S-E2E',$3::jsonb,1,now(),now()),
         ($1,'invoiceLine','I-E2E',$4::jsonb,1,now(),now()),
         ($1,'approvalItem','AP-E2E',$5::jsonb,1,now(),now())`,
      [TENANT,
        JSON.stringify({ id: 'TPL-E2E', name: 'E2E 报表', version: '1', format: 'pdf', controlled: true, updatedAt: now }),
        JSON.stringify({ settlementId: 'S-E2E', customerName: 'E2E客户', amount: 1000, currency: 'CNY', period: '2026-11' }),
        JSON.stringify({ invoiceId: 'I-E2E', invoiceNo: 'INV-E2E', customerName: 'E2E客户', amount: 900, currency: 'CNY', period: '2026-11', status: 'open' }),
        JSON.stringify({ id: 'AP-E2E', title: 'E2E 加班申请', applicant: 'E2E', submittedAt: now, status: 'pending' })],
    );
    check('E0 造数完成（客户资料 / 收货行 / 模板 / 结算 / 发票 / 审批单）', true);

    await start();
    check('E1 起服就绪（真进程）', true, BASE);

    // 显式传 tenantId：不依赖"库里有且只有一个 active 租户"（多租户/并行测试时会 404）
    const login = await call('POST', '/api/auth/login', undefined, {
      username: USER, password: PASS, tenantId: TENANT,
    });
    const token = login.json?.data?.accessToken ?? login.json?.accessToken;
    check('E2 真登录拿到 token', typeof token === 'string' && token.length > 20,
      `status=${login.status} body=${JSON.stringify(login.json).slice(0, 200)}`);
    if (typeof token !== 'string') throw new Error('登录失败');

    // ── 三页：列表
    const cc = await call('GET', '/api/tnet/page/customerConfirm/list?page=1&pageSize=10', token);
    check('E3 客户资料确认页：列表返回真数据', cc.status === 200 && (cc.json?.total ?? 0) >= 1,
      `status=${cc.status} total=${cc.json?.total}`);

    const wr = await call('GET', '/api/tnet/page/warehouseReceiving?page=1&pageSize=10', token);
    check('E4 仓库收货页：列表返回真数据（带 page/pageSize）', wr.status === 200 && (wr.json?.total ?? 0) >= 1,
      `status=${wr.status} total=${wr.json?.total} page=${wr.json?.page}`);

    const rd0 = await call('GET', '/api/tnet/page/ruleDrafts?page=1&pageSize=10', token);
    check('E5 规则草稿页：初始为空列表', rd0.status === 200 && (rd0.json?.total ?? -1) === 0,
      `status=${rd0.status} total=${rd0.json?.total}`);

    // ── 三页：各做一次真实变更
    const conf = await call('POST', '/api/tnet/page/customerConfirm/confirm', token,
      { docId: 'e2e-c1', requestId: 'e2e-req-1' });
    check('E6 确认客户资料 → CONFIRMED 且版本推进', conf.status === 200 && conf.json?.status === 'CONFIRMED',
      `status=${conf.status} version=${conf.json?.version} replayed=${conf.json?.replayed}`);
    const confReplay = await call('POST', '/api/tnet/page/customerConfirm/confirm', token,
      { docId: 'e2e-c1', requestId: 'e2e-req-1' });
    check('E7 同 requestId 重放 → replayed=true', confReplay.json?.replayed === true, `replayed=${confReplay.json?.replayed}`);

    const prep = await call('POST', '/api/tnet/page/warehouseReceiving/prepareInspection', token, { lineId: 'e2e-l1' });
    check('E8 收货行准备检验 → 记录 preparedAt', prep.status === 200 && typeof prep.json?.preparedAt === 'string',
      `status=${prep.status} preparedAt=${String(prep.json?.preparedAt).slice(0, 19)}`);

    const created = await call('POST', '/api/tnet/page/ruleDrafts', token,
      { ruleKey: 'E2E-RK', title: 'E2E 规则', expression: 'amount<=1' });
    check('E9 创建规则草稿 → 200 且 replayed=false', created.status === 200 && created.json?.replayed === false,
      `status=${created.status} id=${created.json?.id}`);

    // ── 变更后复查
    const rd1 = await call('GET', '/api/tnet/page/ruleDrafts?page=1&pageSize=10', token);
    check('E10 规则草稿页：创建后列表可见', rd1.status === 200 && (rd1.json?.total ?? 0) === 1,
      `total=${rd1.json?.total}`);

    const ccAfter = await call('GET', '/api/tnet/page/customerConfirm/list?page=1&pageSize=10&status=CONFIRMED', token);
    check('E11 确认后按状态过滤可见（筛选真生效）', ccAfter.status === 200 && (ccAfter.json?.total ?? 0) === 1,
      `status=${ccAfter.status} total=${ccAfter.json?.total}`);

    // ── 查库复核（不看 UI 提示，看真行）
    const dbC = await pool.query(
      'select doc, version from records_data where tenant_id=$1 and kind=$2 and key=$3',
      [TENANT, 'customerProjectDoc', 'e2e-c1']);
    check('E12 查库：客户资料真落库为 CONFIRMED/v2',
      dbC.rows[0]?.doc?.status === 'CONFIRMED' && String(dbC.rows[0]?.doc?.version) === '2',
      `status=${dbC.rows[0]?.doc?.status} version=${String(dbC.rows[0]?.doc?.version)}`);

    const dbL = await pool.query(
      'select doc from records_data where tenant_id=$1 and kind=$2 and key=$3',
      [TENANT, 'warehouseReceivingLine', 'e2e-l1']);
    check('E13 查库：收货行 preparedAt 已写入', typeof dbL.rows[0]?.doc?.inspectionPreparedAt === 'string',
      `preparedAt=${String(dbL.rows[0]?.doc?.inspectionPreparedAt).slice(0, 19)}`);

    // ── M4-c：REST 别名真打（裸前缀 `/api/<domain>/*` 与 tnet 前缀必须都能命中契约）
    //    这组断言的意义：别名表从 6 条扩到 25 条后，若只有 match() 单测绿、
    //    真实请求仍 404，说明网关分支没接上——必须用真 HTTP 证明。
    const aliasPost = await call('POST', '/api/tnet/document/publication/createDraft', token, {});
    check('E14 别名命中契约并进 schema（空 body → 400，非 404/501）',
      aliasPost.status === 400, `status=${aliasPost.status}`);

    const aliasGetOnCommand = await call('GET', '/api/tnet/document/publication/createDraft', token);
    check('E15 同名路径用 GET → 405（方法校验在别名之后仍生效）',
      aliasGetOnCommand.status === 405, `status=${aliasGetOnCommand.status}`);

    const bareNoHandler = await call('POST', '/api/cost/calculateDraft', token, { projectCode: 'E2E' });
    check('E16 裸前缀别名命中契约、后端无 handler → 501（证明裸前缀已归一，不是 404）',
      bareNoHandler.status === 501, `status=${bareNoHandler.status}`);

    const unknownPath = await call('POST', '/api/tnet/no-such-domain/no-such-action', token, {});
    check('E17 未登记路径 → 404（别名扩充不得把未知路径也吞掉）',
      unknownPath.status === 404, `status=${unknownPath.status}`);

    // ── M4-c 第一批：6 页 12 端点真打（读形状 + 写落库 + 幂等重放）
    const cm = await call('POST', '/api/tnet/complaint-measures', token, {
      complaintId: 'E2E-C1', customerName: 'E2E客户', issue: '划伤', measure: '护板',
      owner: '张三', requestId: 'e2e-cm-1',
    });
    check('E18 客诉措施创建 → 200 且 status=OPEN', cm.status === 200 && cm.json?.status === 'OPEN',
      `status=${cm.status} docStatus=${cm.json?.status}`);

    const cmDup = await call('POST', '/api/tnet/complaint-measures', token, {
      complaintId: 'E2E-C1', customerName: 'E2E客户', issue: '划伤', measure: '护板',
      owner: '张三', requestId: 'e2e-cm-1',
    });
    check('E19 同 requestId 重放 → replayed=true', cmDup.json?.replayed === true,
      `replayed=${String(cmDup.json?.replayed)}`);

    const cmList = await call('GET', '/api/tnet/complaint-measures?page=1&pageSize=10&keyword=E2E', token);
    check('E20 客诉措施列表 → {items,total,page,pageSize} 且筛选生效',
      cmList.status === 200 && cmList.json?.total === 1 && cmList.json?.page === 1,
      `total=${cmList.json?.total} page=${cmList.json?.page} pageSize=${cmList.json?.pageSize}`);

    const fh = await call('POST', '/api/tnet/freight-handoff', token, {
      shipmentNo: 'E2E-SH1', carrierName: '顺达', freightAmount: 880, currency: 'CNY',
    });
    check('E21 运输费用交接 → HANDED_OFF 且返回幂等键', fh.status === 200
      && fh.json?.status === 'HANDED_OFF' && typeof fh.json?.idempotencyKey === 'string',
      `status=${fh.status} handoff=${String(fh.json?.status)}`);

    const es = await call('POST', '/api/tnet/energy-sharing/shares', token, {
      requestId: 'e2e-es-1', sourceId: 'SITE-A', targetSiteId: 'SITE-B', energyKwh: 120,
    });
    check('E22 能源共享创建 → status=shared', es.status === 200 && es.json?.status === 'shared',
      `status=${es.status} share=${String(es.json?.status)}`);

    const ds = await call('POST', '/api/tnet/device-sync/submit', token, {
      deviceId: 'E2E-DEV', deviceName: '三号机', payload: '{"q":1}', idempotencyKey: 'e2e-sync-1',
    });
    const dsDup = await call('POST', '/api/tnet/device-sync/submit', token, {
      deviceId: 'E2E-DEV', deviceName: '三号机', payload: '{"q":1}', idempotencyKey: 'e2e-sync-1',
    });
    check('E23 设备同步：首次 duplicated=false、重放 duplicated=true',
      ds.json?.duplicated === false && dsDup.json?.duplicated === true,
      `first=${String(ds.json?.duplicated)} again=${String(dsDup.json?.duplicated)}`);

    const queue = await call('GET', '/api/tnet/device-sync/queue', token);
    check('E24 同步队列形状是 {tasks,receipts}（不是 items/total）',
      queue.status === 200 && Array.isArray(queue.json?.tasks) && Array.isArray(queue.json?.receipts),
      `keys=${Object.keys(queue.json ?? {}).sort().join(',')}`);

    const ob = await call('POST', '/api/tnet/shop-observations', token, {
      shopId: 'E2E-SHOP', title: '通道堆放', detail: '占道', observer: '李四',
      observedAt: '2026-11-29T10:00:00Z',
    });
    check('E25 现场观察创建 → status=OPEN', ob.status === 200 && ob.json?.status === 'OPEN',
      `status=${ob.status} obs=${String(ob.json?.status)}`);

    const obList = await call('GET', '/api/tnet/shop-observations?page=1&pageSize=10&shopId=E2E-SHOP', token);
    check('E26 现场观察列表按 shopId 过滤 → total=1',
      obList.status === 200 && obList.json?.total === 1, `total=${obList.json?.total}`);

    // 查库复核：不只看 HTTP 200，也不只看响应体 —— 真行必须在
    const dbBatch = await pool.query(
      `select kind, count(*)::int c from records_data
        where tenant_id=$1 and kind = any($2) group by kind order by kind`,
      [TENANT, ['complaintMeasure', 'freightHandoff', 'energyShare', 'syncTask', 'shopObservation']],
    );
    const got = Object.fromEntries(dbBatch.rows.map((r) => [r.kind, r.c]));
    // ── 协作会话（聊天框数据面）：带路径参数的 page 端点必须真命中
    const sendMsg = await call('POST', '/api/tnet/conversations/E2E-CONV/messages', token, {
      authorId: 'e2e-user', authorName: 'E2E', content: '联调第一条',
    });
    check('E28 发消息 → 200 且 conversationId 正确（路径参数被解析）',
      sendMsg.status === 200 && sendMsg.json?.message?.conversationId === 'E2E-CONV',
      `status=${sendMsg.status} conv=${String(sendMsg.json?.message?.conversationId)}`);

    const msgs = await call('GET', '/api/tnet/conversations/E2E-CONV/messages', token);
    check('E29 拉消息 → 1 条且内容一致',
      msgs.status === 200 && msgs.json?.items?.length === 1 && msgs.json?.items?.[0]?.content === '联调第一条',
      `count=${msgs.json?.items?.length}`);

    const convs = await call('GET', '/api/tnet/conversations', token);
    check('E30 会话列表 → 自动建会话且有 lastMessageAt',
      convs.status === 200 && convs.json?.items?.length === 1
      && typeof convs.json?.items?.[0]?.lastMessageAt === 'string',
      `count=${convs.json?.items?.length}`);

    // ── M4-c 第二批：5 页 13 端点（重点验 page 层首个 PUT 与 envelope 形状）
    const tr = await call('POST', '/api/tnet/admin/task-routes', token, {
      name: 'E2E 路由', accountId: 'A-E2E', terminalId: 'T-E2E', profileId: 'P-E2E',
    });
    const trId = String(tr.json?.id ?? '');
    const trPut = await call('PUT', `/api/tnet/admin/task-routes/${trId}`, token, { status: 'disabled' });
    check('E31 PUT 任务路由改状态 → 200 且 disabled（page 层首个非 GET/POST）',
      tr.status === 200 && trPut.status === 200 && trPut.json?.status === 'disabled',
      `post=${tr.status} put=${trPut.status} status=${String(trPut.json?.status)}`);

    const tpls = await call('GET', '/api/tnet/report-templates', token);
    const out2 = await call('POST', '/api/tnet/controlled-outputs', token, {
      templateId: 'TPL-E2E', format: 'pdf', requestedBy: 'e2e', idempotencyKey: 'e2e-out-1',
    });
    check('E32 报表模板可读 + 受控输出申请 pending',
      tpls.status === 200 && tpls.json?.items?.length === 1 && out2.json?.status === 'pending',
      `tpls=${tpls.json?.items?.length} out=${String(out2.json?.status)}`);

    const match = await call('POST', '/api/tnet/invoice-match/match', token, {
      period: '2026-11', pairs: [{ settlementId: 'S-E2E', invoiceId: 'I-E2E' }],
    });
    check('E33 发票核对 → 金额差 100 且 ok=false（不是假成功）',
      match.status === 200 && match.json?.ok === false && match.json?.results?.[0]?.diff === 100,
      `ok=${String(match.json?.ok)} diff=${String(match.json?.results?.[0]?.diff)}`);

    const obs = await call('POST', '/api/tnet/actual-observation/create', token, {
      shift: 'A', area: '一号车间', observer: 'e2e', observedAt: '2026-11-29T08:00:00Z',
      content: 'E2E 观察', riskLevel: 'low', handoverNote: '', requestId: 'e2e-obs-1',
    });
    const obsList = await call('GET', '/api/tnet/actual-observation/list', token);
    check('E34 现场观察走 envelope 形状（code=0 + data 数组）',
      obs.json?.code === 0 && Array.isArray(obsList.json?.data) && obsList.json?.data?.length === 1,
      `create.code=${String(obs.json?.code)} list=${obsList.json?.data?.length}`);

    const ap = await call('POST', '/api/tnet/mobile/approvals/action', token, {
      idempotencyKey: 'e2e-ap-1', payload: { id: 'AP-E2E', action: 'approve', comment: '同意' },
    });
    check('E35 移动审批 approve → approved',
      ap.status === 200 && ap.json?.status === 'approved',
      `status=${ap.status} result=${String(ap.json?.status)}`);

    check('E27 查库：5 个 kind 各落 1 行（幂等没制造重复行）',
      got.complaintMeasure === 1 && got.freightHandoff === 1 && got.energyShare === 1
      && got.syncTask === 1 && got.shopObservation === 1,
      JSON.stringify(got));
  } finally {
    await stop();
    await pool.end().catch(() => undefined);
  }

  const failed = rows.filter((r) => !r[1]);
  console.log(`\n通过 ${rows.length - failed.length}/${rows.length}`);
  if (failed.length > 0) {
    console.log(`M4-E2E-FAIL（${failed.length} 项）`);
    process.exit(1);
  }
  console.log('M4-E2E-PASS');
  process.exit(0);
}

void main().catch((e: unknown) => {
  console.error(`M4-E2E-FAIL（异常）：${(e as Error)?.message ?? String(e)}`);
  void stop().finally(() => process.exit(1));
});
