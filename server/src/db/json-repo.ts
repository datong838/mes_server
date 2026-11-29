/**
 * json-repo.ts —— 通用 repo adapter（M3 卡 a-01）。
 *
 * 一句话：把「按 key 存取一份 JSON」的 repo 方法，接到 `JsonStore` 的 7 个原语上，
 * 一个工厂吃下 17 条异步接口 api 的 76 个方法，不为每条写代码。
 *
 * 三条不能让步的规则（都是踩出来的，见方案 §3.3.10）：
 *   ① **分派键是三段 `(apiId, depsKey, method)`**：同一 api 的 molds / receipts /
 *      dependencies 是独立命名空间。`mold.retire` 有**两个同名 `save`**（模具 vs 回执），
 *      只按 apiId+method 分派必然串库。
 *   ② **写读必须同键**：写方法常从载荷字段取键（`saveDraft(record)` → `record.draftId`），
 *      读方法常从位置参数取键（`findDraft(tenantId, draftId)`）。这两条路径必须落到同一个 key，
 *      否则接口 2xx、GET 却 404——行数增加掩盖一切，是最难发现的一类假成功。
 *      做法：键 = 位置参数**去掉租户参数**（租户已是行维度）用 `\u0000` 拼接；
 *      载荷侧按候选字段取第一个非空字符串。两边天然对齐。
 *   ③ **规格外一律显性失败**：spec 里没有的 route、取不到键、载荷不是对象 → 抛错，不猜。
 *      猜错会静默写坏数据，比 500 难查十倍。
 *
 * spec 由 `scripts/gen-repo-dispatch-spec.ts` 从 entity-kinds.json + 方法签名生成，
 * 不手抄（手抄必漂移）。5 处 spec 表达不了的语义走 `special`（见下）。
 */
import { PgRepoError, repoErrors } from './pg-repo.contract.js';
import { contractOf, validateRecord } from './field-contract.js';
import type { JsonStore } from './json-store.js';
import { DISPATCH_SPEC } from './repo-dispatch-spec.generated.js';

type Op = 'read' | 'write' | 'insert' | 'insertIfAbsent' | 'has' | 'list' | 'count' | 'delete' | 'cas' | 'version';

export interface RepoDispatchEntry {
  kind: string;
  op: Op;
  key: string[];
  payload?: string;
  special?: 'double-write' | 'gateway-check' | 'cas-bool';
}

export interface RepoDispatchSpec {
  entries: Record<string, RepoDispatchEntry>;
}

const SPEC = DISPATCH_SPEC as unknown as Record<string, RepoDispatchEntry>;

export interface JsonRepoDeps {
  store: JsonStore;
  apiId: string;
  /** 依赖字段名（molds / receipts / repo / store …），决定命名空间。 */
  depsKey: string;
  /** 本租户 id：位置参数里等于它的参数会被当成"租户前缀"丢掉（租户已是行维度）。 */
  tenantId: string;
  /** 写入前是否按字段契约校验 doc（生产注入 true；调试/压测可关）。 */
  validate?: boolean;
  /** 覆盖 spec（测试用），默认读生成的规格。 */
  spec?: Record<string, RepoDispatchEntry>;
  /** 没有字段契约的 kind（表里没建模）会被跳过校验并回调一次，便于波末审计看见。 */
  onUnvalidatedKind?: (kind: string) => void;
}

export function routeOf(apiId: string, depsKey: string, method: string): string {
  return `${apiId}#${depsKey}#${method}`;
}


/**
 * 写入前校验：只有**表里建模过**的 kind 才校验。
 *
 * 为什么不"表里没有就报错"：契约表是从载荷类型推出来的，有些 kind 是适配过程派生
 * （如双载荷里的 `departmentDraft:...`），没有对应记录类型可推，强行报错会让正常写入被拒（假红）。
 * 但也不能静默——没有契约的 kind 通过 `onUnvalidatedKind` 回调暴露，波末审计要能看到。
 */
function validateIfKnown(kind: string, doc: unknown, deps: JsonRepoDeps, method: string): void {
  if (deps.validate === false) return;
  if (contractOf(kind) === undefined) {
    deps.onUnvalidatedKind?.(kind);
    return;
  }
  try {
    validateRecord(kind, doc);
  } catch (err) {
    if (err instanceof PgRepoError) {
      throw new PgRepoError(err.code, `${method}: ${err.message}`, { ...(err.details ?? {}), kind });
    }
    throw err;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 位置参数 → 键：去掉租户参数后按序拼接。 */
function keyFromArgs(args: readonly unknown[], tenantId: string): string {
  const parts = args.map((a) => String(a ?? '')).filter((p) => p.length > 0 && p !== tenantId);
  if (parts.length === 0) {
    throw repoErrors.keyUnresolved('keyFromArgs', 'all positional args empty or tenant-only');
  }
  return parts.join('\u0000');
}

/** 载荷字段 → 键：按 spec 给的候选顺序取第一个非空字符串。 */
function keyFromRecord(record: unknown, candidates: readonly string[], method: string): string {
  if (!isPlainObject(record)) {
    throw repoErrors.keyUnresolved(method, 'payload is not a plain object');
  }
  for (const name of candidates) {
    const v = record[name];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  throw repoErrors.keyUnresolved(method, `none of [${candidates.join(', ')}] is a non-empty string`);
}

function resolveKey(entry: RepoDispatchEntry, args: readonly unknown[], tenantId: string, method: string): string {
  const spec = entry.key;
  if (spec.length === 0) throw repoErrors.keyUnresolved(method, 'spec has no key expression');
  if (spec[0].startsWith('rec:')) {
    // 写方法的键在载荷里：载荷 = payload 指定位置的实参
    const payloadArg = args[0];
    return keyFromRecord(payloadArg, spec.map((s) => s.slice(4)), method);
  }
  const picked = spec.map((s) => args[Number(s.slice(3))]);
  return keyFromArgs(picked, tenantId);
}

function payloadOf(entry: RepoDispatchEntry, args: readonly unknown[]): unknown {
  const p = entry.payload ?? 'arg0';
  if (p === 'last') return args[args.length - 1];
  return args[Number(p.slice(3))];
}

/**
 * 专用适配：spec 表达不了的语义。三个都是实测出来的（§3.3.10 一）。
 */
async function runSpecial(
  entry: RepoDispatchEntry,
  deps: JsonRepoDeps,
  method: string,
  args: readonly unknown[],
): Promise<unknown> {
  const { store } = deps;

  // ① 双载荷：department 的 saveReceipt(key, receipt, draft) 一次写两份。
  //    按"只取最后一个载荷"的通则会把 draft 丢掉，接口仍 2xx —— 实证过的假成功形状。
  if (entry.special === 'double-write') {
    const [key, receipt, draft] = args as [string, Record<string, unknown>, Record<string, unknown>];
    if (typeof key !== 'string' || !isPlainObject(receipt) || !isPlainObject(draft)) {
      throw new PgRepoError('REPO_PAYLOAD_INVALID', `${method}: expect (key, receipt, draft)`, { method });
    }
    validateIfKnown(entry.kind, receipt, deps, method);
    await store.put(entry.kind, key, receipt);
    // 草稿与回执是两个集合：草稿用独立 kind（同 api 命名空间），不回执里塞
    const draftKind = `departmentDraft:${deps.apiId}`;
    const draftKey = keyFromRecord(draft, ['draftId', 'id', 'key'], method);
    validateIfKnown(draftKind, draft, deps, method);
    await store.put(draftKind, draftKey, draft);
    return undefined;
  }

  // ② 依赖网关：mold.retire 的 checkApproval / checkEvidence / checkPolicy
  //    查的是**别的集合**（审批/证据/政策），不是本集合里的某一行。
  if (entry.special === 'gateway-check') {
    const input = args[0];
    if (!isPlainObject(input)) {
      throw new PgRepoError('REPO_PAYLOAD_INVALID', `${method}: expect an input object`, { method });
    }
    const ids: string[] = [];
    for (const field of ['approvalRef', 'revisionId', 'snapshotId', 'reportId']) {
      const v = input[field];
      if (typeof v === 'string') ids.push(v);
      if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') ids.push(x);
    }
    const revisionIds = input['revisionIds'];
    if (Array.isArray(revisionIds)) for (const x of revisionIds) if (typeof x === 'string') ids.push(x);
    if (ids.length === 0) {
      throw new PgRepoError('REPO_PAYLOAD_INVALID', `${method}: input has no reference id`, { method });
    }
    const missing: string[] = [];
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      if (!(await store.has(entry.kind, id))) missing.push(id);
    }
    return missing.length === 0 ? { ok: true } : { ok: false, reason: `不可用: ${missing.join(',')}` };
  }

  // ③ CAS 返 boolean：openInspection.updateDraftVersion(id, expected, next)
  //    冲突不抛异常，返回 false 让 handler 自己组装 VERSION_CONFLICT（业务约定）。
  if (entry.special === 'cas-bool') {
    const [id, expected, next] = args as [string, unknown, unknown];
    if (typeof id !== 'string' || (typeof expected !== 'string' && typeof expected !== 'number')) {
      throw new PgRepoError('REPO_PAYLOAD_INVALID', `${method}: expect (id, expectedVersion, nextVersion)`, { method });
    }
    const patched = await store.patch<Record<string, unknown>>(entry.kind, id, String(expected), (current) => ({
      ...current,
      version: next,
    }));
    return patched !== undefined;
  }

  throw repoErrors.unsupported(`special adapter "${String(entry.special)}" (${method})`);
}

async function dispatch(
  deps: JsonRepoDeps,
  spec: Record<string, RepoDispatchEntry>,
  method: string,
  args: readonly unknown[],
): Promise<unknown> {
  const entry = spec[routeOf(deps.apiId, deps.depsKey, method)];
  if (entry === undefined) {
    // 显性失败：spec 外的方法一律不走通用 adapter（a-02 那 5 条同步 handler 就落在这里）
    throw new PgRepoError('REPO_ROUTE_UNKNOWN', `${deps.apiId}#${deps.depsKey}#${method} is not in dispatch spec`, {
      apiId: deps.apiId,
      depsKey: deps.depsKey,
      method,
    });
  }
  const { store } = deps;

  if (entry.special) return runSpecial(entry, deps, method, args);

  const key = resolveKey(entry, args, deps.tenantId, method);

  switch (entry.op) {
    case 'read': {
      const rec = await store.get<unknown>(entry.kind, key);
      return rec?.doc;
    }
    case 'has':
      return store.has(entry.kind, key);
    case 'count':
      return store.count(entry.kind);
    case 'list': {
      const rows = await store.list<unknown>(entry.kind);
      return rows.map((r) => r.doc);
    }
    case 'delete':
      return store.remove(entry.kind, key);
    case 'version': {
      const rec = await store.get<Record<string, unknown>>(entry.kind, key);
      const v = rec?.doc?.['version'];
      return v === undefined || v === null ? undefined : Number(v);
    }
    case 'write': {
      const doc = payloadOf(entry, args);
      if (!isPlainObject(doc)) {
        throw new PgRepoError('REPO_PAYLOAD_INVALID', `${method}: payload is not a plain object`, { method });
      }
      validateIfKnown(entry.kind, doc, deps, method);
      await store.put(entry.kind, key, doc);
      return undefined;
    }
    case 'insert': {
      const doc = payloadOf(entry, args);
      if (!isPlainObject(doc)) {
        throw new PgRepoError('REPO_PAYLOAD_INVALID', `${method}: payload is not a plain object`, { method });
      }
      validateIfKnown(entry.kind, doc, deps, method);
      await store.insert(entry.kind, key, doc);
      return undefined;
    }
    case 'insertIfAbsent': {
      const doc = payloadOf(entry, args);
      if (!isPlainObject(doc)) {
        throw new PgRepoError('REPO_PAYLOAD_INVALID', `${method}: payload is not a plain object`, { method });
      }
      const existing = await store.get<unknown>(entry.kind, key);
      if (existing !== undefined) return { inserted: false, existing: existing.doc };
      const inserted = await store
        .insert(entry.kind, key, doc)
        .then(() => true)
        .catch((err: unknown) => {
          // 并发下两个请求都以为自己是第一个：23505 不算错，交给调用方走"已存在"分支
          if (err instanceof PgRepoError && err.code === 'RECORD_ALREADY_EXISTS') return false;
          throw err;
        });
      if (!inserted) {
        const again = await store.get<unknown>(entry.kind, key);
        return { inserted: false, existing: again?.doc };
      }
      return { inserted: true };
    }
    case 'cas': {
      // 通用 CAS：按 (expected, next) 语义的写法与 cas-bool 相同，但 spec 没给时走显性失败
      throw repoErrors.unsupported(`${method} (cas without adapter)`);
    }
    default: {
      const never: never = entry.op;
      throw repoErrors.unsupported(`op ${String(never)}`);
    }
  }
}

/**
 * 造一个按规格分派的 repo 代理。
 *
 * 返回 `unknown` 是有意的：22 条 api 的 repo 接口各不相同，调用方（registry）
 * 按 manifest 的 depsType 断言即可；这里不做泛型体操，避免"类型漂亮但行为错"。
 */
export function createJsonRepo(deps: JsonRepoDeps): unknown {
  const spec = deps.spec ?? SPEC;
  const proxy = new Proxy(
    {},
    {
      get(_target, prop: string | symbol) {
        if (typeof prop !== 'string') return undefined;
        // 只允许"方法"，其它属性访问返回 undefined（避免 instanceof/JSON.stringify 出事）
        if (prop === 'then' || prop === 'toJSON' || prop === 'constructor') return undefined;
        return (...args: unknown[]) => dispatch(deps, spec, prop, args);
      },
      has(_target, prop: string | symbol) {
        return typeof prop === 'string' && (deps.spec ?? SPEC)[routeOf(deps.apiId, deps.depsKey, prop)] !== undefined;
      },
    },
  );
  return proxy;
}

/** 某 api 在通用 adapter 里覆盖了哪些 (depsKey, method)，给 registry 与验收脚本用。 */
export function coveredRoutes(spec: Record<string, RepoDispatchEntry> = SPEC): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const route of Object.keys(spec)) {
    const [apiId, depsKey, method] = route.split('#');
    const list = out.get(apiId) ?? [];
    list.push(`${depsKey}.${method}`);
    out.set(apiId, list);
  }
  return out;
}
