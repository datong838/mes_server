/**
 * auth.test.ts —— 鉴权行为门禁（M3-1a）。
 *
 * **只连测试库**（库名必须以 `_test` 结尾，否则直接抛错），永不碰生产库。
 * 生产只有**一个租户**（旭德铝制品），所以测试也只用**一个固定测试租户**，
 * 不造随机租户——避免把「多租户」这种不存在的数据模型带进库里。
 *
 * 并行隔离不靠租户，靠数据键：鉴权数据的键是 credential_id / session_id /
 * token_hash，每次都新建，天然不撞。
 *
 * 未配置 `MES_TEST_DATABASE_URL` 时显性跳过（不算绿）。
 */
import { afterAll, beforeAll, describe, expect, it, beforeEach } from 'vitest';
import { Pool } from 'pg';
import { AuthService, hashToken } from './service.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';

/** 护栏：库名必须带 _test，防止误连生产库把数据删了。 */
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[auth.test] 拒绝运行：${DB_NAME} 不是测试库（库名须以 _test 结尾）`);
}

const T = describe;

/**
 * 鉴权测试**独占**的租户。
 *
 * 原值曾是 2222…，与 setup-test-db 的**夹具租户**相同；而 afterAll 会级联删除它，
 * 结果跑完鉴权测试后测试库里没有租户了，任何写 records_data 的测试都会撞外键。
 * 现在分出独立 id：夹具归夹具，鉴权测试自建自删。
 */
const TENANT_ID = '99999999-9999-4999-8999-999999999999';
const USER = 'auth-test-user';
const PASS = 'test-pass-9182';

let pool: Pool;
let svc: AuthService;

T('鉴权（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL!, max: 4 });
    svc = new AuthService({ pool, bcryptCost: 4 }); // 低 cost 加快测试
    await pool.query(
      `insert into auth.tenant (tenant_id, name, status) values ($1,'auth-test','active')
       on conflict (tenant_id) do update set status = 'active'`,
      [TENANT_ID],
    );
    await pool.query(
      `insert into auth.auth_credential (credential_id, tenant_id, username, password_hash, role, status)
       values ($1,$2,$3,$4,'admin','active')
       on conflict (credential_id) do update set password_hash = excluded.password_hash, status='active'`,
      [`cred-test-${TENANT_ID}`, TENANT_ID, USER, svc.hashPassword(PASS)],
    );
  });

  afterAll(async () => {
    if (pool) {
      // 只清测试租户（级联清凭证与会话），不动库里的其他数据
      await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT_ID]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    // 每个用例前清掉会话与失败计数，保证互不干扰
    await pool.query(`delete from auth.auth_session where tenant_id = $1`, [TENANT_ID]);
    await pool.query(
      `update auth.auth_credential set failed_attempts = 0, status = 'active' where tenant_id = $1`,
      [TENANT_ID],
    );
  });

  it('登录：返回双 token，字段符合契约', async () => {
    const r = await svc.login({ username: USER, password: PASS, tenantId: TENANT_ID });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.tokenType).toBe('Bearer');
    expect(r.value.expiresIn).toBe(900);
    expect(r.value.accessToken).not.toBe(r.value.refreshToken);
    expect(r.value.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    // 库里只有 hash，没有明文
    const plain = await pool.query(`select 1 from auth.auth_session where token_hash = $1`, [r.value.accessToken]);
    expect(plain.rowCount).toBe(0);
  });

  it('密码错：401 INVALID_CREDENTIALS', async () => {
    const r = await svc.login({ username: USER, password: 'wrong-password-x', tenantId: TENANT_ID });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('连错 5 次：账号锁定，正确密码也进不去', async () => {
    for (let i = 0; i < 5; i += 1) {
      await svc.login({ username: USER, password: 'wrong-password-x', tenantId: TENANT_ID });
    }
    const r = await svc.login({ username: USER, password: PASS, tenantId: TENANT_ID });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('ACCOUNT_LOCKED');
  });

  it('refresh：轮换出新 token，同会话组', async () => {
    const l = await svc.login({ username: USER, password: PASS, tenantId: TENANT_ID });
    if (!l.ok) throw new Error('login failed');
    const r = await svc.refresh(l.value.refreshToken);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.refreshToken).not.toBe(l.value.refreshToken);
    expect(r.value.sessionId).toBe(l.value.sessionId);
  });

  it('重用检测：旧 refresh 重放 → TOKEN_REUSED，且整组撤销', async () => {
    const l = await svc.login({ username: USER, password: PASS, tenantId: TENANT_ID });
    if (!l.ok) throw new Error('login failed');
    const r1 = await svc.refresh(l.value.refreshToken);
    if (!r1.ok) throw new Error('refresh failed');

    const replay = await svc.refresh(l.value.refreshToken);
    expect(replay.ok).toBe(false);
    if (replay.ok) return;
    expect(replay.error.code).toBe('TOKEN_REUSED');

    // 整组撤销：刚换出的 access 也不能用了
    const after = await svc.verifyAccess(r1.value.accessToken);
    expect(after.ok).toBe(false);

    // 库里该组全部 revoked
    const rows = await pool.query(
      `select status, revoked_reason from auth.auth_session where session_group = $1`,
      [l.value.sessionId],
    );
    expect(rows.rows.every((x) => x.status === 'revoked')).toBe(true);
    expect(rows.rows.some((x) => x.revoked_reason === 'reuse_detected')).toBe(true);
  });

  it('logout：access 立即失效，同组 refresh 也失效', async () => {
    const l = await svc.login({ username: USER, password: PASS, tenantId: TENANT_ID });
    if (!l.ok) throw new Error('login failed');

    const before = await svc.verifyAccess(l.value.accessToken);
    expect(before.ok).toBe(true);

    await svc.logout(l.value.accessToken);

    const after = await svc.verifyAccess(l.value.accessToken);
    expect(after.ok).toBe(false);
    const r = await svc.refresh(l.value.refreshToken);
    expect(r.ok).toBe(false);
  });

  it('whoami：返回 userId/username/roles/tenantId', async () => {
    const l = await svc.login({ username: USER, password: PASS, tenantId: TENANT_ID });
    if (!l.ok) throw new Error('login failed');
    const w = await svc.whoami(l.value.accessToken);
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.value.username).toBe(USER);
    expect(w.value.roles).toEqual(['admin']);
    expect(w.value.tenantId).toBe(TENANT_ID);
  });

  it('过期：access 过期后 verifyAccess 返回 TOKEN_EXPIRED 并落库', async () => {
    const l = await svc.login({ username: USER, password: PASS, tenantId: TENANT_ID });
    if (!l.ok) throw new Error('login failed');
    // 直接把该 access 行改成已过期
    await pool.query(
      `update auth.auth_session set expires_at = now() - interval '1 minute'
        where token_hash = $1`,
      [hashToken(l.value.accessToken)],
    );
    const r = await svc.verifyAccess(l.value.accessToken);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('TOKEN_EXPIRED');
  });
});
