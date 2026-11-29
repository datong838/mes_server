/**
 * request-context.ts —— M3 接线地基：请求级租户上下文（2026-11-29）。
 *
 * 为什么必须有它：
 *   `HandlerFn = (input) => Promise<unknown>` 的签名里**没有 tenantId**，
 *   而 `JsonStore` 建库必须传 tenantId（见 db/json-store.ts:23）。此前全库无
 *   AsyncLocalStorage，registry 只能把 store 做成进程级单例——那会让所有租户
 *   共用一份数据，是静默串库（比报错更难查十倍）。
 *
 * 设计（只新增、不改任何既有契约）：
 *   ① 用 Node 原生 AsyncLocalStorage 承载 principal。deps 仍是进程级单例，
 *      但 store 工厂可以传 `() => currentTenantId()` 作 getter，租户按请求解析。
 *   ② **无上下文时显性失败**（`NoRequestContextError`），绝不回落默认租户——
 *      静默用一个"兜底租户"写入，正是跨租户串库的根源。
 *   ③ tenantId 只从鉴权后的 principal 取；body 里的 tenantId 一律忽略（防越权，
 *      见 M3 子方案 §3.3.6「所有读写带 tenant_id，来自会话不从 body 取」）。
 *   ④ 不碰 server.ts 的 HandlerFn 签名，也不碰 registry.ts——本模块是纯增量。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** 与 server.ts 的 PrincipalLike 结构兼容（此处不 import，避免循环依赖）。 */
export interface RequestPrincipal {
  credentialId: string;
  tenantId: string;
  sessionGroup?: string;
}

/** 无请求上下文却想取租户：显性失败，不猜默认租户。 */
export class NoRequestContextError extends Error {
  readonly code = 'NO_REQUEST_CONTEXT';
  constructor(hint = 'currentTenantId() called outside withRequestContext') {
    super(hint);
    this.name = 'NoRequestContextError';
  }
}

const storage = new AsyncLocalStorage<RequestPrincipal>();

/** 把一个鉴权后的 principal 铺进整条异步调用链。fn 内任意 await 深度都能读到。 */
export function withRequestContext<T>(principal: RequestPrincipal, fn: () => T): T {
  return storage.run(principal, fn);
}

/** 当前 principal；链外返回 undefined（供调用方自行决定降级或失败）。 */
export function currentPrincipal(): RequestPrincipal | undefined {
  return storage.getStore();
}

/** 当前租户 id；**链外或租户缺失一律抛 NoRequestContextError**，绝不静默兜底。 */
export function currentTenantId(): string {
  const p = storage.getStore();
  if (!p || typeof p.tenantId !== 'string' || p.tenantId.length === 0) {
    throw new NoRequestContextError();
  }
  return p.tenantId;
}

/** 惰性租户 getter——注入 store 的 deps.tenantId 用这个，使单例 store 按请求解析租户。 */
export function tenantIdGetter(): () => string {
  return () => currentTenantId();
}
