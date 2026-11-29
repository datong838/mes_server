/**
 * contract-kind.ts —— 契约 apiId → HTTP 方法的唯一判定处。
 *
 * 为什么单独抽出来（2026-11-29 M4-c）：
 *   `cloud/contracts/schemas/INDEX.json` 的 apis[] 只有 `api_id`，没有 `kind` 字段。
 *   `gen-endpoints.ts` 直接读 `a.kind` 得到 `undefined`，于是"方法不一致"判成
 *   `undefined === 'query' ? 'GET' : 'POST'` → 永远按 POST 比，GET 类错配被漏掉，
 *   报告里还印出 `kind=undefined` 这种无法复核的字段；`gen-rest-alias.ts` 另写了一份
 *   同义启发式。两处口径必须收敛成一处，否则大盘点与别名表会互相矛盾。
 *
 * 规则严格对齐网关真身 `cloud/server/src/http/router.ts:99-104`：
 *   INDEX 有 kind 字段就用；没有则只认 `.get` 后缀 → query(GET)，其余 → command(POST)。
 *   不要在这里扩大读动词集合（例如把 list / preview 前缀也算 GET）——网关不会这么判，
 *   扩大只会造出"报告说 GET、实际 405"的假红。
 */

export type ContractKind = 'command' | 'query';

/** 契约 apiId → kind。与 router.ts 的回退规则逐字一致。 */
export function contractKind(apiId: string, indexedKind?: string): ContractKind {
  if (indexedKind === 'query' || indexedKind === 'command') return indexedKind;
  return apiId.endsWith('.get') ? 'query' : 'command';
}

/** 契约 apiId → 前端应当使用的 HTTP 方法。 */
export function expectedMethod(apiId: string, indexedKind?: string): 'GET' | 'POST' {
  return contractKind(apiId, indexedKind) === 'query' ? 'GET' : 'POST';
}
