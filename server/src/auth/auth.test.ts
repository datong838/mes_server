/**
 * auth.test.ts —— 鉴权行为门禁（M3-1a）。
 *
 * 需要真库：设置 `MES_DATABASE_URL`（如 postgres://mrpmes@127.0.0.1:5432/mes_shard_01）。
 * 未设置时**显性跳过**并打印原因——不算绿，避免「无库也全绿」的假象。
 *
 * 自建临时租户与用户，跑完级联清理，不碰 seed 的 dev 数据。
 */
import { afterAll, beforeAll, describe, expect, it, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AuthService, hashToken } from './service.js';

const DB_URL = process.env.MES_DATABASE_URL;
if (!DB_URL) {
  console.warn('[auth.test] 跳过：未设置 MES_DATABASE_URL（需要真库才能验证会话行为）');
}

const T = DB_URL ? describe : describe.skip;

const TENANT_ID = randomUUID();
const USER = 'auth-test-user';
const PASS = 'test-pass-9182';

let pool: Pool;
let svc: AuthService;

T('鉴权（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL!, max: 4 });
    svc = new AuthService({ pool, bcryptCost: 4 }); // 低 cost 加快测试
    await pool.query(
      `insert into auth.tenant (tenant_id, name, status) values ($1,'auth-test','active')`,
      [TENANT_ID],
    );
    await pool.query(
      `insert into auth.auth_credential (credential_id, tenant_id, username, password_hash, role, status)
       values ($1,$2,$3,$4,'admin','active')`,
      [`cred-test-${TENANT_ID}`, TENANT_ID, USER, svc.hashPassword(PASS)],
    );
  });

  afterAll(async () => {
    if (pool) {
      await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT_ID]); // cascade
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
