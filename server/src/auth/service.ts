/**
 * service.ts —— 鉴权服务（M3-1a 核心，自研实现）。
 *
 * 设计依据（公开标准，非任何具体产品）：
 *   · RFC 9700 §4.14   刷新令牌必须轮换；检测到重用即视为泄露，撤销整个授权链
 *   · RFC 9700 §4.14.2  服务端必须能撤销单个会话
 *   · NIST SP 800-63B §5.1.1.2  密码用带盐慢哈希（bcrypt）
 *   · NIST SP 800-63B §5.2.2    限制连续失败尝试
 *
 * 核心取舍：access token 用**随机串 + 服务端存 sha256**，不用无状态 JWT。
 * 理由：JWT 签发后在有效期内无法撤回，与「logout 立即生效」冲突。代价是每请求
 * 一次索引查询（auth_session.token_hash 唯一索引），换来即时吊销与整组撤销。
 *
 * 会话模型：
 *   session_group  一次登录一个组；access 与 refresh 两行同组
 *   parent_hash    refresh 轮换链：新 refresh 记录「由谁换出」
 *   revoked_reason logout / rotated / reuse_detected / expired / admin
 */
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import bcrypt from 'bcryptjs';

// ── 契约常量 ────────────────────────────────────────────────
export const ACCESS_TTL_MS = 15 * 60 * 1000;          // 15 分钟
export const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
export const BCRYPT_COST = 10;
export const MAX_FAILED_ATTEMPTS = 5;
export const TOKEN_BYTES = 32;

export type AuthErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_DISABLED'
  | 'ACCOUNT_LOCKED'
  | 'TENANT_NOT_FOUND'
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REUSED'
  | 'INTERNAL_ERROR';

export interface AuthError { code: AuthErrorCode; message: string }
export type Ok<T> = { ok: true; value: T };
export type Fail = { ok: false; error: AuthError };
export type Res<T> = Ok<T> | Fail;

export interface SessionIssue {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;   // 秒
  sessionId: string;   // 即 session_group，前端可用来「退出其他设备」
  userId: string;
}

export interface Principal {
  credentialId: string;
  tenantId: string;
  sessionGroup: string;
}

export interface Whoami {
  userId: string;
  username: string;
  roles: string[];
  tenantId: string;
  /** 员工真实姓名（需 auth_credential.staff_id 绑定员工档案）；未绑定为 null */
  actorName?: string | null;
  /** 租户/工厂名称；取不到为 null */
  tenantName?: string | null;
}

export interface AuthServiceDeps {
  /** M3-1a 单库；M3-1b 接入分片路由后改为按租户取 pool。 */
  pool: Pool;
  now?: () => Date;
  accessTtlMs?: number;
  refreshTtlMs?: number;
  bcryptCost?: number;
}

/** 明文 token → 库里存的 sha256（永不落明文）。 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

function fail(code: AuthErrorCode, message: string): Fail {
  return { ok: false, error: { code, message } };
}

interface CredentialRow {
  credential_id: string;
  tenant_id: string;
  username: string;
  password_hash: string;
  role: string;
  status: 'active' | 'disabled' | 'locked';
  failed_attempts: number;
  staff_id?: string | null;
}

interface SessionRow {
  session_id: string;
  credential_id: string;
  tenant_id: string;
  token_hash: string;
  token_kind: 'access' | 'refresh';
  status: 'active' | 'revoked' | 'expired';
  session_group: string;
  parent_hash: string | null;
  revoked_reason: string | null;
  expires_at: Date;
}

export class AuthService {
  private readonly now: () => Date;
  private readonly accessTtl: number;
  private readonly refreshTtl: number;
  private readonly cost: number;

  constructor(private readonly deps: AuthServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.accessTtl = deps.accessTtlMs ?? ACCESS_TTL_MS;
    this.refreshTtl = deps.refreshTtlMs ?? REFRESH_TTL_MS;
    this.cost = deps.bcryptCost ?? BCRYPT_COST;
  }

  private get pool(): Pool { return this.deps.pool; }

  /** 建号/改密用：生成符合库层 bcrypt 约束的哈希。 */
  hashPassword(password: string): string {
    return bcrypt.hashSync(password, this.cost);
  }

  // ── 登录 ──────────────────────────────────────────────────
  async login(input: { username: string; password: string; tenantId?: string }): Promise<Res<SessionIssue>> {
    const username = typeof input?.username === 'string' ? input.username.trim() : '';
    const password = typeof input?.password === 'string' ? input.password : '';
    if (!username || !password) return fail('INVALID_ARGUMENT', 'username and password are required');
    if (password.length < 8 || password.length > 256) {
      return fail('INVALID_ARGUMENT', 'password length must be 8..256');
    }

    const tenant = await this.resolveTenant(input?.tenantId);
    if (!tenant) return fail('TENANT_NOT_FOUND', 'tenant not found');

    const { rows } = await this.pool.query<CredentialRow>(
      `select credential_id, tenant_id, username, password_hash, role, status, failed_attempts, staff_id
         from auth.auth_credential
        where tenant_id = $1 and username = $2`,
      [tenant, username],
    );
    const cred = rows[0];
    // 用户不存在也走一次哈希比较，避免时间侧信道暴露账号是否存在
    const hash = cred?.password_hash ?? '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidinva';
    const matched = await bcrypt.compare(password, hash);

    if (!cred || !matched) {
      if (cred) await this.registerFailure(cred);
      return fail('INVALID_CREDENTIALS', 'invalid username or password');
    }
    if (cred.status === 'disabled') return fail('ACCOUNT_DISABLED', 'account is disabled');
    if (cred.status === 'locked') return fail('ACCOUNT_LOCKED', 'account is locked');

    await this.pool.query(
      `update auth.auth_credential
          set failed_attempts = 0, last_login_at = $2, updated_at = $2
        where credential_id = $1`,
      [cred.credential_id, this.now().toISOString()],
    );

    const sessionGroup = randomUUID();
    const issue = await this.issuePair(cred.credential_id, cred.tenant_id, sessionGroup, null);
    return { ok: true, value: issue };
  }

  private async registerFailure(cred: CredentialRow): Promise<void> {
    const next = cred.failed_attempts + 1;
    const status = next >= MAX_FAILED_ATTEMPTS ? 'locked' : cred.status;
    await this.pool.query(
      `update auth.auth_credential
          set failed_attempts = $2, status = $3, updated_at = $4
        where credential_id = $1`,
      [cred.credential_id, next, status, this.now().toISOString()],
    );
  }

  private async resolveTenant(tenantId?: string): Promise<string | null> {
    if (tenantId) {
      const r = await this.pool.query(
        `select tenant_id from auth.tenant where tenant_id = $1 and status = 'active'`,
        [tenantId],
      );
      return r.rows[0]?.tenant_id ?? null;
    }
    // 未指定租户：单租户期取唯一 active 租户；多租户时必须显式传 tenantId
    const r = await this.pool.query(
      `select tenant_id from auth.tenant where status = 'active' order by tenant_id limit 2`,
    );
    if (r.rows.length === 1) return r.rows[0].tenant_id;
    return null;
  }

  // ── 刷新（轮换 + 重用检测）──────────────────────────────────
  async refresh(refreshToken: string): Promise<Res<SessionIssue>> {
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
      return fail('INVALID_ARGUMENT', 'refreshToken is required');
    }
    const hash = hashToken(refreshToken);
    const s = await this.findSession(hash);
    if (!s) return fail('TOKEN_INVALID', 'refresh token not recognized');
    if (s.token_kind !== 'refresh') return fail('TOKEN_INVALID', 'token kind mismatch');

    if (s.status === 'revoked') {
      // 关键：已轮换的旧 refresh 被二次使用 = 泄露信号 → 撤销整组
      if (s.revoked_reason === 'rotated') {
        await this.revokeGroup(s.session_group, 'reuse_detected');
        return fail('TOKEN_REUSED', 'refresh token reuse detected; session revoked');
      }
      return fail('TOKEN_INVALID', 'refresh token already revoked');
    }
    if (s.status === 'expired' || s.expires_at.getTime() <= this.now().getTime()) {
      await this.markExpired(s.session_id);
      return fail('TOKEN_EXPIRED', 'refresh token expired');
    }

    const cred = await this.findCredential(s.credential_id);
    if (!cred) return fail('TOKEN_INVALID', 'credential no longer exists');
    if (cred.status !== 'active') return fail('ACCOUNT_LOCKED', `account is ${cred.status}`);

    // 轮换：旧 refresh 作废，签发新一对（同组，parent 指旧 hash）
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `update auth.auth_session
            set status = 'revoked', revoked_reason = 'rotated'
          where session_id = $1`,
        [s.session_id],
      );
      // 同组的旧 access 一并作废，避免「换了新令牌旧 access 还能用」
      await client.query(
        `update auth.auth_session
            set status = 'revoked', revoked_reason = 'rotated'
          where session_group = $1 and token_kind = 'access' and status = 'active'`,
        [s.session_group],
      );
      const issue = await this.insertPair(client, cred.credential_id, cred.tenant_id, s.session_group, hash);
      await client.query('commit');
      return { ok: true, value: issue };
    } catch (e) {
      await client.query('rollback');
      throw e;
    } finally {
      client.release();
    }
  }

  // ── 登出（撤销整组）─────────────────────────────────────────
  async logout(accessToken: string): Promise<Res<{ ok: true }>> {
    const s = await this.findSession(hashToken(accessToken));
    if (!s) {
      // 幂等：token 无效也返回成功，不泄露会话是否存在
      return { ok: true, value: { ok: true } };
    }
    await this.revokeGroup(s.session_group, 'logout');
    return { ok: true, value: { ok: true } };
  }

  // ── 校验 access（中间件用）──────────────────────────────────
  async verifyAccess(accessToken: string): Promise<Res<Principal>> {
    if (typeof accessToken !== 'string' || accessToken.length === 0) {
      return fail('TOKEN_INVALID', 'missing token');
    }
    const s = await this.findSession(hashToken(accessToken));
    if (!s) return fail('TOKEN_INVALID', 'token not recognized');
    if (s.token_kind !== 'access') return fail('TOKEN_INVALID', 'token kind mismatch');
    if (s.status === 'revoked') return fail('TOKEN_INVALID', `token revoked (${s.revoked_reason ?? 'unknown'})`);
    if (s.status === 'expired' || s.expires_at.getTime() <= this.now().getTime()) {
      await this.markExpired(s.session_id);
      return fail('TOKEN_EXPIRED', 'access token expired');
    }
    const cred = await this.findCredential(s.credential_id);
    if (!cred) return fail('TOKEN_INVALID', 'credential no longer exists');
    if (cred.status !== 'active') return fail('ACCOUNT_LOCKED', `account is ${cred.status}`);
    return {
      ok: true,
      value: { credentialId: cred.credential_id, tenantId: cred.tenant_id, sessionGroup: s.session_group },
    };
  }

  /**
   * 未登录时（AUTH_MODE=off）的展示身份：只给经营主体名，不含任何权限。
   * 顶栏「工厂范围」用它显示真实租户名，而不是写死「一厂」。
   */
  async guestIdentity(): Promise<{
    tenantId: string | null; tenantName: string | null;
    staffActive: number | null; staffTotal: number | null;
  }> {
    const id = process.env.DEV_TENANT_ID ?? null;
    if (!id) return { tenantId: null, tenantName: null, staffActive: null, staffTotal: null };
    try {
      const t = await this.pool.query<{ name: string }>(
        `select name from public.tenant where id = $1`, [id]);
      // 在册人数取**新库员工主档** employee（active 3,460 / left 570 / 共 4,030），
      // 不是老库 pubygxx（1,026 条岗位记录）—— 两个口径差 3 倍，混用会让顶栏少报一大截。
      const e = await this.pool.query<{ active: string; total: string }>(
        `select count(*) filter (where status = 'active')::text active, count(*)::text total
           from public.employee where tenant_id = $1`, [id]).catch(() => null);
      return {
        tenantId: id,
        tenantName: t.rows[0]?.name ?? null,
        staffActive: e ? Number(e.rows[0]?.active ?? 0) : null,
        staffTotal: e ? Number(e.rows[0]?.total ?? 0) : null,
      };
    } catch {
      return { tenantId: id, tenantName: null, staffActive: null, staffTotal: null };
    }
  }

  async whoami(accessToken: string): Promise<Res<Whoami>> {
    const p = await this.verifyAccess(accessToken);
    if (!p.ok) return p;
    const cred = await this.findCredential(p.value.credentialId);
    if (!cred) return fail('TOKEN_INVALID', 'credential no longer exists');
    // 姓名与租户名：员工档案绑定（staff_id）才有姓名；租户名直接取 tenant.name
    let actorName: string | null = null;
    let tenantName: string | null = null;
    try {
      if (cred.staff_id) {
        const e = await this.pool.query<{ name: string }>(
          `select name from public.employee where id = $1`, [cred.staff_id]);
        actorName = e.rows[0]?.name ?? null;
      }
      const t = await this.pool.query<{ name: string }>(
        `select name from public.tenant where id = $1`, [cred.tenant_id]);
      tenantName = t.rows[0]?.name ?? null;
    } catch {
      // 取不到名字不影响鉴权本身：保持 null，调用方显示账号名
    }
    return {
      ok: true,
      value: {
        userId: cred.credential_id,
        username: cred.username,
        roles: [cred.role],
        tenantId: cred.tenant_id,
        actorName,
        tenantName,
      },
    };
  }

  // ── 内部 ──────────────────────────────────────────────────
  private async findSession(tokenHash: string): Promise<SessionRow | null> {
    const r = await this.pool.query<SessionRow>(
      `select session_id, credential_id, tenant_id, token_hash, token_kind, status,
              session_group, parent_hash, revoked_reason, expires_at
         from auth.auth_session where token_hash = $1`,
      [tokenHash],
    );
    return r.rows[0] ?? null;
  }

  private async findCredential(id: string): Promise<CredentialRow | null> {
    const r = await this.pool.query<CredentialRow>(
      `select credential_id, tenant_id, username, password_hash, role, status, failed_attempts
         from auth.auth_credential where credential_id = $1`,
      [id],
    );
    return r.rows[0] ?? null;
  }

  private async markExpired(sessionId: string): Promise<void> {
    await this.pool.query(
      `update auth.auth_session
          set status = 'expired', revoked_reason = coalesce(revoked_reason, 'expired')
        where session_id = $1 and status = 'active'`,
      [sessionId],
    );
  }

  private async revokeGroup(group: string, reason: 'logout' | 'reuse_detected'): Promise<void> {
    await this.pool.query(
      `update auth.auth_session
          set status = 'revoked', revoked_reason = $2
        where session_group = $1 and status = 'active'`,
      [group, reason],
    );
  }

  private async issuePair(
    credentialId: string, tenantId: string, group: string, parentHash: string | null,
  ): Promise<SessionIssue> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const issue = await this.insertPair(client, credentialId, tenantId, group, parentHash);
      await client.query('commit');
      return issue;
    } catch (e) {
      await client.query('rollback');
      throw e;
    } finally {
      client.release();
    }
  }

  private async insertPair(
    c: PoolClient, credentialId: string, tenantId: string, group: string, parentHash: string | null,
  ): Promise<SessionIssue> {
    const access = newToken();
    const refresh = newToken();
    const now = this.now();
    const accessExp = new Date(now.getTime() + this.accessTtl);
    const refreshExp = new Date(now.getTime() + this.refreshTtl);

    await c.query(
      `insert into auth.auth_session
         (session_id, credential_id, tenant_id, token_hash, token_kind, status,
          session_group, parent_hash, issued_at, expires_at)
       values ($1,$2,$3,$4,'access','active',$5,$6,$7,$8)`,
      [randomUUID(), credentialId, tenantId, hashToken(access), group, parentHash, now.toISOString(), accessExp.toISOString()],
    );
    await c.query(
      `insert into auth.auth_session
         (session_id, credential_id, tenant_id, token_hash, token_kind, status,
          session_group, parent_hash, issued_at, expires_at)
       values ($1,$2,$3,$4,'refresh','active',$5,$6,$7,$8)`,
      [randomUUID(), credentialId, tenantId, hashToken(refresh), group, parentHash, now.toISOString(), refreshExp.toISOString()],
    );

    return {
      accessToken: access,
      refreshToken: refresh,
      tokenType: 'Bearer',
      expiresIn: Math.floor(this.accessTtl / 1000),
      sessionId: group,
      userId: credentialId,
    };
  }
}
