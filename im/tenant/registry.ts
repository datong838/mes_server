/**
 * tenant/registry.ts —— T-Q4-tenant-binding：tenant_id → SDKAppID + SecretKey 解析。
 *
 * 纪律（01 设计 §1.2）：
 *   · 一租户一 SDKAppID，禁止一个应用多租户共用；
 *   · SecretKey 只从服务端环境/租户文件读入内存，不进日志、不进存档、不下发；
 *   · 解析结果与 `app.json` 的映射必须一致（不一致即配置错误，启动失败而不是带病运行）。
 *
 * 纯逻辑 + 可注入的配置源，方便单测（不实际读 .env）。
 */
import { readFileSync } from 'node:fs';

export class TenantBindingError extends Error {
  readonly code: 'TENANT_NOT_BOUND' | 'CONFIG_INVALID' | 'SECRET_MISSING' | 'APP_MISMATCH';

  constructor(code: TenantBindingError['code'], message: string) {
    super(message);
    this.name = 'TenantBindingError';
    this.code = code;
  }
}

export interface TenantImBinding {
  tenantId: string;
  sdkAppId: number;
  secretKey: string;
  adminIdentifier: string;
}

export interface AppJson {
  apps: Array<{ tenantId: string; sdkAppId: number; adminIdentifier?: string }>;
}

/** 从 `cloud/im/app.json` 读映射（公开信息，可入库）。 */
export function loadAppJson(path: string): AppJson {
  const raw = JSON.parse(readFileSync(path, 'utf-8')) as AppJson;
  if (!Array.isArray(raw.apps)) throw new TenantBindingError('CONFIG_INVALID', 'app.json 缺少 apps[]');
  for (const a of raw.apps) {
    if (!Number.isInteger(a.sdkAppId) || a.sdkAppId <= 0) {
      throw new TenantBindingError('CONFIG_INVALID', `app.json 中 ${a.tenantId} 的 sdkAppId 非法`);
    }
  }
  return raw;
}

/** 单租户期：从进程环境解析（对应 cloud/im/.env）。 */
export function resolveFromEnv(tenantId: string, env: NodeJS.ProcessEnv, app: AppJson): TenantImBinding {
  const bound = app.apps.find((a) => a.tenantId === tenantId);
  if (bound === undefined) {
    throw new TenantBindingError('TENANT_NOT_BOUND', `租户 ${tenantId} 没有 IM 应用绑定（app.json）`);
  }
  const envTenant = (env.TENANT_ID ?? '').trim();
  if (envTenant !== '' && envTenant !== tenantId) {
    throw new TenantBindingError('APP_MISMATCH', `环境 TENANT_ID=${envTenant} 与请求租户 ${tenantId} 不一致`);
  }
  const sdkAppId = Number(env.IM_SDKAPPID);
  if (!Number.isInteger(sdkAppId) || sdkAppId <= 0) {
    throw new TenantBindingError('CONFIG_INVALID', `IM_SDKAPPID 非法或缺失（当前租户 ${tenantId}）`);
  }
  if (sdkAppId !== bound.sdkAppId) {
    throw new TenantBindingError(
      'APP_MISMATCH',
      `IM_SDKAPPID(${sdkAppId}) 与 app.json 中 ${tenantId} 的 ${bound.sdkAppId} 不一致`,
    );
  }
  const secretKey = (env.IM_SECRETKEY ?? '').trim();
  if (secretKey === '' || secretKey.startsWith('replace_with_')) {
    throw new TenantBindingError('SECRET_MISSING', 'IM_SECRETKEY 缺失或仍是占位符');
  }
  return {
    tenantId, sdkAppId, secretKey,
    adminIdentifier: (env.IM_ADMIN_IDENTIFIER ?? '').trim() || bound.adminIdentifier || 'administrator',
  };
}

/**
 * 多租户期：`cloud/im/tenants/.env.<tenantId>` 每租户一文件。
 * 检查点：文件名必须 `.env.<tenant>` 形式（`<tenant>.env` 会漏网入库，直接拒绝）。
 */
export function resolveFromTenantFile(tenantId: string, dir: string, app: AppJson): TenantImBinding {
  const bound = app.apps.find((a) => a.tenantId === tenantId);
  if (bound === undefined) {
    throw new TenantBindingError('TENANT_NOT_BOUND', `租户 ${tenantId} 没有 IM 应用绑定（app.json）`);
  }
  const file = `${dir}/.env.${tenantId}`;
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch {
    throw new TenantBindingError('TENANT_NOT_BOUND', `缺少租户凭据文件 ${file}`);
  }
  const kv = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) kv.set(m[1], m[2]);
  }
  const sdkAppId = Number(kv.get('IM_SDKAPPID') ?? '0');
  if (sdkAppId !== bound.sdkAppId) {
    throw new TenantBindingError('APP_MISMATCH', `租户文件 SDKAppID(${sdkAppId}) 与 app.json(${bound.sdkAppId}) 不一致`);
  }
  const secretKey = (kv.get('IM_SECRETKEY') ?? '').trim();
  if (secretKey === '' || secretKey.startsWith('replace_with_')) {
    throw new TenantBindingError('SECRET_MISSING', `租户 ${tenantId} 的 IM_SECRETKEY 缺失或为占位符`);
  }
  return {
    tenantId, sdkAppId, secretKey,
    adminIdentifier: (kv.get('IM_ADMIN_IDENTIFIER') ?? '').trim() || bound.adminIdentifier || 'administrator',
  };
}

/** 日志/错误统一用这个投影：**永不**包含 secretKey。 */
export function describeBinding(b: TenantImBinding): { tenantId: string; sdkAppId: number; secretKey: '***' } {
  return { tenantId: b.tenantId, sdkAppId: b.sdkAppId, secretKey: '***' };
}
