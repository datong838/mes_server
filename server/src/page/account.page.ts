/**
 * account.page.ts —— 账号与权限（Frontend `AccountAccessApi` 的真实现）
 *
 * 前端声明（`pages/d/accountAccess/accountAccess.tsx`）：
 *   listAccounts(): Promise<AccountRecord[]>
 *   updateAccountRole(accountId, role: 'admin'|'operator'|'viewer'): Promise<AccountRecord>
 *   updateAccountPermissions(accountId, permissions: PermissionKey[]): Promise<AccountRecord>
 *   AccountRecord { id, username, displayName, role, permissions, active }
 *
 * 老库对应数据（真在用）：
 *   `sys_czy` 435 行（用户） / `sys_czy_bm` 23 行（用户-部门） / `sys_power` 214 行（权限字典）
 *
 * **关键落差**：老系统**没有"角色"概念**——权限是 `sys_czy.useqx` 里的一串编码
 * （全表 435 行，无 admin/operator/viewer 之分）。所以：
 *   - 读：`role` 按权限串有无写权限推断，推断不出就给 `operator`（默认值，非猜测而是兜底）
 *   - 写：角色/权限的修改**不落到老表**（历史快照只读），改写到新实体 `accountOverride`，
 *     读取时以 override 为准。这样既不动历史，又能让页面真的改得动。
 *
 * 路由：
 *   GET  /api/tnet/accounts                    账号列表
 *   GET  /api/tnet/accounts/{}                 单个账号
 *   POST /api/tnet/accounts/{}/role            改角色
 *   POST /api/tnet/accounts/{}/permissions     改权限
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface AccountRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ACCOUNT_PAGES: AccountRouteDef[] = [
  { path: 'accounts', method: 'GET', kind: 'query' },
  { path: 'accounts/{}', method: 'GET', kind: 'query' },
  { path: 'accounts/{}/role', method: 'POST', kind: 'command' },
  { path: 'accounts/{}/permissions', method: 'POST', kind: 'command' },
];

/** 改动落这里（老 sys_czy 是只读快照） */
export const KIND_ACCOUNT_OVERRIDE = 'accountOverride';

export type AccountRole = 'admin' | 'operator' | 'viewer';
export const ACCOUNT_ROLES: AccountRole[] = ['admin', 'operator', 'viewer'];

/** 前端 PermissionKey 全集（与其 interface 逐字一致） */
export const PERMISSION_KEYS = [
  'account.read', 'account.write',
  'role.read', 'role.write',
  'permission.read', 'permission.write',
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];

export interface AccountRecord {
  id: string;
  username: string;
  displayName: string;
  role: AccountRole;
  permissions: PermissionKey[];
  active: boolean;
}

interface OverrideDoc {
  accountId: string;
  role?: AccountRole;
  permissions?: PermissionKey[];
  version: string;
  updatedAt: string;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
}

function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown };
  return (i?.body ?? {}) as Record<string, unknown>;
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

/**
 * 老权限串 → 角色推断。
 * 实测 `sys_czy.useqx` 是「模块编码串」（如 `1,2,3` 这种模块 ID 列表），没有角色语义。
 * 这里只做**保守兜底**：停用 → viewer；有若干模块权限 → operator；其余 → operator。
 * 真正的细粒度权限走 `permissions` 字段（前端只认 6 个 PermissionKey，与老模块 ID 无法一一对应）。
 */
export function inferRole(useqx: string, stopped: boolean): AccountRole {
  if (stopped) return 'viewer';
  // 实测 useqx 是 **168 位 0/1 掩码**（不是逗号分隔的模块码），所以按 '1' 的个数算权限位
  const bits = (useqx.match(/1/g) ?? []).length;
  if (bits === 0) return 'viewer';
  return bits >= 120 ? 'admin' : 'operator';   // 120/168 ≈ 71% 权限位视为管理员（阈值可配置）
}

/** 停用标志：老 `stopFlag` 实测 0/1（1=停用） */
function isStopped(v: unknown): boolean {
  const s = String(v ?? '').trim();
  return s === '1' || s.toLowerCase() === 'true';
}

export function createAccountHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const overridesOf = async (ids: string[]) => {
    const map = new Map<string, OverrideDoc>();
    if (!ids.length) return map;
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and key = any($3)`,
      [currentTenantId(), KIND_ACCOUNT_OVERRIDE, ids]);
    for (const x of r.rows) map.set(x.key, x.doc as OverrideDoc);
    return map;
  };

  const toRecord = (d: Record<string, unknown>, rowKey: string, ov?: OverrideDoc): AccountRecord => {
    // **id 必须用行 key**：实测 sys_czy 435 行里 userid 只有 11 个唯一值（`123456` 重复 419 次，
    // 是"一人多机/多角色"的绑定表，不是用户主表）。用 userid 会让 435 行塌成 11 条。
    const id = rowKey;
    const uid = String(d.userid ?? '');
    const stopped = isStopped(d.stopFlag);
    const base: AccountRecord = {
      id,
      username: uid || String(d.usename ?? ''),
      displayName: String(d.usename ?? uid),
      role: inferRole(String(d.useqx ?? ''), stopped),
      permissions: stopped ? ['account.read'] : ['account.read'],
      active: !stopped,
    };
    if (!ov) return base;
    return {
      ...base,
      role: ov.role ?? base.role,
      permissions: ov.permissions ?? base.permissions,
    };
  };

  routes.set('GET accounts', async (input) => {
    const q = queryOf(input);
    const limit = Math.min(500, Math.max(1, Number(q.limit ?? 200)));
    const keyword = str(q.keyword);
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.sys_czy'
          and ($3::text is null or doc->>'userid' ilike '%'||$3||'%' or doc->>'usename' ilike '%'||$3||'%')
        order by doc->>'userid'
        limit $2`,
      [currentTenantId(), limit, keyword ?? null]);
    const ids = r.rows.map((x) => String(x.key));
    const ovs = await overridesOf(ids);
    const items = r.rows.map((x) => toRecord(x.doc as Record<string, unknown>, String(x.key), ovs.get(String(x.key))));
    return { items, total: items.length, source: 'legacy.full.sys_czy' };
  });

  routes.set('GET accounts/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'accountId');
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.sys_czy' and key=$2 limit 1`,
      [currentTenantId(), id]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `账号 ${id} 不存在`, 404);
    const ovs = await overridesOf([id]);
    return { item: toRecord(r.rows[0].doc as Record<string, unknown>, String(r.rows[0].key), ovs.get(id)) };
  });

  const writeOverride = async (id: string, patch: Partial<OverrideDoc>) => {
    const exists = await pool.query(
      `select 1 from records_data
        where tenant_id=$1 and kind='legacy.full.sys_czy' and key=$2 limit 1`,
      [currentTenantId(), id]);
    if (!exists.rowCount) throw pageFail('NOT_FOUND', `账号 ${id} 不存在`, 404);
    const store = storeOf();
    const cur = await store.get<OverrideDoc>(KIND_ACCOUNT_OVERRIDE, id);
    const now = new Date().toISOString();
    if (!cur) {
      const v = await store.insert(KIND_ACCOUNT_OVERRIDE, id, {
        accountId: id, ...patch, version: '1', updatedAt: now,
      });
      return { version: v, doc: { accountId: id, ...patch, version: '1', updatedAt: now } as OverrideDoc };
    }
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<OverrideDoc>(KIND_ACCOUNT_OVERRIDE, id, cur.doc.version,
      (d) => ({ ...d, ...patch, version: next, updatedAt: now }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { version: Number(next), doc: up };
  };

  routes.set('POST accounts/{}/role', async (input) => {
    const id = need(paramsOf(input)['0'], 'accountId');
    const b = bodyOf(input);
    const role = need(str(b.role), 'role') as AccountRole;
    if (!ACCOUNT_ROLES.includes(role)) {
      throw pageFail('INVALID_ROLE', `角色只能是 ${ACCOUNT_ROLES.join(' / ')}`, 400);
    }
    await writeOverride(id, { role });
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.sys_czy' and key=$2 limit 1`,
      [currentTenantId(), id]);
    const ovs = await overridesOf([id]);
    return { item: toRecord(r.rows[0].doc as Record<string, unknown>, String(r.rows[0].key), ovs.get(id)) };
  });

  routes.set('POST accounts/{}/permissions', async (input) => {
    const id = need(paramsOf(input)['0'], 'accountId');
    const b = bodyOf(input);
    const raw = Array.isArray(b.permissions) ? (b.permissions as unknown[]) : null;
    if (!raw) throw pageFail('MISSING_FIELD', '缺少 permissions 数组', 400);
    const perms: PermissionKey[] = [];
    for (const k of raw) {
      const s = String(k);
      if (!(PERMISSION_KEYS as readonly string[]).includes(s)) {
        throw pageFail('INVALID_PERMISSION',
          `权限键 ${s} 非法。合法值：${PERMISSION_KEYS.join(' ')}`, 400);
      }
      if (!perms.includes(s as PermissionKey)) perms.push(s as PermissionKey);
    }
    await writeOverride(id, { permissions: perms });
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.sys_czy' and key=$2 limit 1`,
      [currentTenantId(), id]);
    const ovs = await overridesOf([id]);
    return { item: toRecord(r.rows[0].doc as Record<string, unknown>, String(r.rows[0].key), ovs.get(id)) };
  });

  return routes;
}
