/**
 * registry.ts —— M2 步 3：139 个 handler 的注册（含 repo 单例注入）。
 *
 * 关键决策（来自评审必炸 4 + 开干后的实测）：
 *  1. **入口名不统一**：139 个 handler 的导出名形形色色（handleXxx / xxxHandler /
 *     createDraft / moldRetire…），无法单一正则绑定 → `handler-manifest.json`
 *     由 gen-handler-manifest.ts 评分产出（139/139 高置信，3 个人工裁定）。
 *  2. **动态 import**：139 个文件静态 import 会让 tsc 编译变慢且脆弱，
 *     改为按 manifest 动态 import（首次请求加载并缓存）。
 *  3. **repo 单例**：每个 handler 工厂若接受 deps，注入共享 repo 实例（同一域一个），
 *     保证跨 handler 数据可见（评审必炸 4：各自 new 会让「建单后查不到」活到 M4）。
 *     但 139 个工厂签名不统一，统一注入不可行 → 采用「能注入就注入，不能就让它内建，
 *     并以跨 handler 可见性测试验证」的务实策略，测试失败即中止线 5。
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import type { HandlerFn, HandlerResolver } from './server.js';
import { currentPrincipal } from './request-context.js';
import { pgRepoExportName, pgRepoPathsFromHandler, type PgRepoDeps } from '../db/pg-repo.contract.js';

/**
 * 入口调用形态（从**源码签名**判定，不看 fn.length——默认参数会让 length 骗人：
 * `f(input, deps = {})` 的 length 是 1，实测把 7 条卡错判成工厂）。
 *
 *  - `input-deps`：`export function f(input, deps)` —— 直接 `f(input, deps)`；
 *  - `factory`：`export function f(deps)` 返回 handler —— `f(deps)` 再按返回形态调用
 *    （返回 2 参 = `(ctx, input)`，返回 1 参 = `(input)`）。
 *
 * 2026-11-29 实测事故：43 条曾 501 的 API 接线后 25 条 500，根因就是这里一律当
 * “工厂”调 `f(handlerDeps)` → 真入口 `(input, deps)` 收到 deps 当 input、deps 缺失。
 */
type EntryShape = 'input-deps' | 'factory';

function paramCount(sig: string): number {
  const s = sig.replace(/\s+/g, ' ').trim();
  if (s === '') return 0;
  let d = 0;
  let cur = '';
  const parts: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '=' && s[i + 1] === '>') { cur += '=>'; i++; continue; } // 箭头不算泛型括号
    if (c === '(' || c === '[' || c === '{' || c === '<') d++;
    else if (c === ')' || c === ']' || c === '}' || c === '>') d--;
    if (c === ',' && d === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.filter((p) => p.trim() !== '').length;
}

/**
 * 工厂返回的**实例**上，哪个方法是「收原始输入」的公开入口？
 *
 * 2026-11-29 实测：本仓两种命名约定并存，不能按名字猜——
 *   · `execute(raw: unknown)` 公开 + `handle(request)` 私有（sampling_sharing）
 *   · `handle(raw: unknown)` 公开 + `execute(request)` 私有（master.location / purchase.order）
 * 判据取真相：形参类型是 `unknown`/`any` 的那个方法是原始入口。
 */
function rawMethodOf(handlerFile: string): 'execute' | 'handle' | undefined {
  const text = readFileSync(handlerFile, 'utf-8');
  const raw: Record<string, boolean> = {};
  for (const m of text.matchAll(/(?:async\s+)?(execute|handle)\s*\(\s*\w+\s*:\s*([A-Za-z_][\w.<>[\]| ]*)/g)) {
    const name = m[1];
    const type = m[2].trim();
    if (/^(unknown|any)\b/.test(type)) raw[name] = true;
  }
  if (raw['execute'] === true) return 'execute';
  if (raw['handle'] === true) return 'handle';
  return undefined;
}
function entryParamCount(handlerFile: string, entry: string): number | null {
  const text = readFileSync(handlerFile, 'utf-8');
  const esc = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `export\\s+(?:async\\s+)?(?:function\\s+${esc}\\s*(?:<[^>]*>)?\\s*\\(|const\\s+${esc}\\s*=\\s*(?:async\\s*)?\\()`,
  );
  const m = re.exec(text);
  if (m === null) return null;
  let i = m.index + m[0].length;
  let depth = 1;
  let sig = '';
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) break;
    }
    sig += c;
  }
  return paramCount(sig);
}

interface ManifestEntry {
  apiId: string;
  file: string;
  entry: string | null;
  kind: 'direct' | 'factory' | 'instance';
  /** AST 判定的调用协议（M2 收口新增，供 M3 接库时按协议装配）。 */
  invoke?: 'direct' | 'with-deps' | 'factory' | 'factory-instance' | 'factory-object';
  /** 实测确认必须外部注入 repo/store（M2 无库）→ 不注册，返 501 NEEDS_REPOSITORY。 */
  needsRepository?: boolean;
  depsType?: string | null;
  requiredDeps?: string[];
  confidence: 'high' | 'medium' | 'needsReview';
  resultShape: 'result-union' | 'ok-result' | 'http-envelope' | 'unknown';
}

export interface RegistryOptions {
  manifestPath: string;
  /** 模块根（manifest 里 file 是相对路径，基于它 resolve）。 */
  baseDir: string;
  /** 可选的 repo 覆盖表：apiId → 工厂参数。M2 默认空（用 handler 内建）。 */
  repoOverrides?: Map<string, unknown>;
  /**
   * M3 接线（2026-11-29）：按 apiId 提供 pg-repo 的基础设施依赖。
   * 提供了 → needsRepository 条目走「动态 import .pg-repo.js + 注入 deps」
   * 注册为真 handler（43 条 501 → 真可打）；未提供（或返 undefined，如
   * 无库模式）→ 维持 M2 的 501 显性失败。
   * 传入的 deps 必须已带 pool/tenantId/now：tenantId 由调用方从 ALS 取。
   */
  pgRepoDeps?: (apiId: string) => PgRepoDeps | undefined;
}

/** 不可用原因（供 HTTP 层决定 501 的 code）。 */
export type UnavailableReason = 'NEEDS_REPOSITORY';

export interface Registry extends HandlerResolver {
  size(): number;
  apiIds(): string[];
  /** 预加载全部（起服时调用，暴露 import 失败而不是等第一个请求）。 */
  preload(): Promise<{ loaded: number; skipped: number; failed: Array<{ apiId: string; error: string }> }>;
  shapes(): Map<string, string>;
  /** 未注册但已登记的原因（needsRepository 等）。 */
  unavailable(apiId: string): UnavailableReason | undefined;
  /** 实测确认需外部注入的 apiId 清单（M3 接库清单）。 */
  needsRepositoryIds(): string[];
}

export function createRegistry(opts: RegistryOptions): Registry {
  const manifest = JSON.parse(readFileSync(opts.manifestPath, 'utf8')) as { entries: ManifestEntry[] };
  const cache = new Map<string, HandlerFn>();
  const shapes = new Map<string, string>();
  const index = new Map<string, ManifestEntry>();
  const blocked = new Map<string, UnavailableReason>();
  for (const e of manifest.entries) {
    if (!e.entry) continue;
    // needsRepository：无 pgRepoDeps 时维持 M2 显性失败（501）。
    // 有 pgRepoDeps（M3 接线）→ 正常进 index，load() 走 pg-repo 装配。
    if (e.needsRepository && !opts.pgRepoDeps) {
      blocked.set(e.apiId, 'NEEDS_REPOSITORY');
      continue;
    }
    index.set(e.apiId, e);
    shapes.set(e.apiId, e.resultShape);
  }

  async function load(apiId: string): Promise<HandlerFn | undefined> {
    const cached = cache.get(apiId);
    if (cached) return cached;
    const e = index.get(apiId);
    if (!e || !e.entry) return undefined;

    // ── M3 接线：needsRepository 且有 pgRepoDeps → pg-repo / 通用 adapter 装配 ──
    // 关键设计（2026-11-29）：**装配必须发生在请求期**，不能在这里（preload 时）。
    // PgRepoDeps.tenantId 是 string 且必须来自会话（ALS），启动期根本没有租户上下文；
    // 若在此构造 repo，tenantId 会被锁死成占位值 → 跨租户串库。
    // 43 条两类（2026-11-29 实测分账）：
    //   · 21 张有专属 .pg-repo.ts → 动态 import + pgRepoExportName 取工厂；
    //   · 22 张无专属文件 → a-01 通用 adapter（createJsonRepo，按 depsKey 分命名空间）。
    if (e.needsRepository && opts.pgRepoDeps) {
      const { ts } = pgRepoPathsFromHandler(e.file);
      const repoAbs = join(opts.baseDir, ts);
      const hasDedicated = existsSync(repoAbs);
      const mod = (await import(new URL(e.file.replace(/^\.\//, '').replace(/\.ts$/, '.js'), `file://${opts.baseDir}/`).href)) as Record<string, unknown>;
      const fn = mod[e.entry];
      if (typeof fn !== 'function') {
        if (fn !== null && typeof fn === 'object'
          && typeof (fn as { handle?: unknown }).handle === 'function') {
          const inst = fn as { handle: (i: unknown) => unknown };
          const boundInst: HandlerFn = (input: unknown) => Promise.resolve(inst.handle(input));
          cache.set(apiId, boundInst);
          return boundInst;
        }
        throw new Error(`pg-repo 装配失败：${apiId} 入口不是函数（entry=${e.entry}）`);
      }
      const repoKeys = (e.requiredDeps ?? []).filter(
        (k) => !['clock', 'now', 'newId', 'ids', 'digest'].includes(k),
      );
      const calls = e.requiredDeps ?? [];

      let dedicatedFactory: ((d: PgRepoDeps) => unknown) | undefined;
      let createJsonStoreFn: ((d: { db: unknown; tenantId: string; now: () => Date }) => unknown) | undefined;
      let createJsonRepoFn: ((d: Record<string, unknown>) => unknown) | undefined;
      if (hasDedicated) {
        const rel = ts.replace(/^\.\//, '').replace(/\.ts$/, '.js');
        const repoMod = (await import(new URL(rel, `file://${opts.baseDir}/`).href)) as Record<string, unknown>;
        const f = repoMod[pgRepoExportName(apiId)];
        if (typeof f !== 'function') {
          throw new Error(`pg-repo 装配失败：${apiId} 缺导出 ${pgRepoExportName(apiId)}`);
        }
        dedicatedFactory = f as (d: PgRepoDeps) => unknown;
      } else {
        // 通用 adapter：路径按契约推导 src/db/{json-store,json-repo}.js
        const storeMod = (await import(new URL('src/db/json-store.js', `file://${opts.baseDir}/`).href)) as Record<string, unknown>;
        const repoMod = (await import(new URL('src/db/json-repo.js', `file://${opts.baseDir}/`).href)) as Record<string, unknown>;
        createJsonStoreFn = storeMod['createJsonStore'] as typeof createJsonStoreFn;
        createJsonRepoFn = repoMod['createJsonRepo'] as typeof createJsonRepoFn;
        if (typeof createJsonStoreFn !== 'function' || typeof createJsonRepoFn !== 'function') {
          throw new Error(`通用 adapter 装配失败：${apiId} 缺 createJsonStore/createJsonRepo 导出`);
        }
      }

      // 入口形态从源码签名判定（1 参=工厂；≥2 参=直接 (input, deps) 调用）
      const paramN = entryParamCount(join(opts.baseDir, e.file), e.entry);
      const shape: EntryShape = (paramN ?? 1) >= 2 ? 'input-deps' : 'factory';

      // 请求期装配的闭包（模块只 import 一次，repo/handler 每请求实例化——
      // repo 无状态只是 store 闭包，开销极小；tenantId 必须逐请求隔离）
      const boundPg: HandlerFn = async (input: unknown) => {
        const deps = opts.pgRepoDeps!(apiId);
        if (!deps) {
          throw new Error(`NO_REQUEST_CONTEXT: ${apiId} 需要请求租户上下文（ALS）才能装配 repo`);
        }
        const handlerDeps: Record<string, unknown> = {};
        if (dedicatedFactory) {
          const repo = dedicatedFactory(deps);
          for (const k of repoKeys) handlerDeps[k] = repo;
        } else {
          const store = createJsonStoreFn!({
            db: deps.pool,
            tenantId: deps.tenantId,
            now: deps.now,
          });
          for (const k of repoKeys) {
            handlerDeps[k] = createJsonRepoFn!({
              store,
              apiId,
              depsKey: k,
              tenantId: deps.tenantId,
              validate: true,
            });
          }
        }
        // 纯函数依赖：本仓存在**两种时钟/ID 约定**（`clock()` 直接调用 vs
        // `clock.now()` 方法；`ids.next()` vs `newId()`）。统一注入兼容双形态，
        // 运行时两种写法都成立（deps 在装配层是 unknown，不影响 handler 的类型）。
        const clockFn = Object.assign((): Date => new Date(), { now: (): Date => new Date() });
        const idFn = Object.assign((): string => randomUUID(), { next: (): string => randomUUID() });
        if (calls.includes('now')) handlerDeps['now'] = (): Date => new Date();
        if (calls.includes('newId')) handlerDeps['newId'] = (): string => randomUUID();
        if (calls.includes('generateId')) handlerDeps['generateId'] = (): string => randomUUID();
        if (calls.includes('clock')) handlerDeps['clock'] = clockFn;
        if (calls.includes('ids')) handlerDeps['ids'] = idFn;

        // 形态①：入口本身就是 (input, deps) —— 直接调，deps 走形参而非工厂入参
        if (shape === 'input-deps') {
          return await (fn as (i: unknown, d: unknown) => unknown)(input, handlerDeps);
        }

        // 形态②：入口是工厂，先造 handler 再按返回参数量调用
        const created = (fn as (d: unknown) => unknown)(handlerDeps);
        if (typeof created === 'function') {
          if ((created as { length?: number }).length !== undefined
            && (created as { length: number }).length >= 2) {
            // 返回 (ctx, input)：ctx 只能来自请求期鉴权上下文（ALS），不许客户端传
            const p = currentPrincipal();
            if (!p) {
              throw new Error(`NO_REQUEST_CONTEXT: ${apiId} 的 handler 需要 (ctx, input)，但无鉴权上下文`);
            }
            const ctx = { tenantId: p.tenantId, principalId: p.credentialId };
            return await (created as (c: unknown, i: unknown) => unknown)(ctx, input);
          }
          return await (created as HandlerFn)(input);
        }
        // 工厂返回「对象形态」：按源码真相取收 raw 的那个方法（execute / handle 语义不一致）
        if (created !== null && typeof created === 'object') {
          const inst = created as { handle?: unknown; execute?: unknown };
          const pref = rawMethodOf(join(opts.baseDir, e.file));
          const order: Array<'execute' | 'handle'> = pref === 'handle'
            ? ['handle', 'execute']
            : ['execute', 'handle'];
          for (const name of order) {
            const candidate = inst[name];
            if (typeof candidate === 'function') {
              return await (candidate as (i: unknown) => unknown).call(inst, input);
            }
          }
        }
        throw new Error(`pg-repo 装配失败：${apiId} 工厂返回形态未识别（invoke=${e.invoke}）`);
      };
      cache.set(apiId, boundPg);
      return boundPg;
    }

    // file 形如 src/xxx/yyy.handler.ts → 相对 baseDir 的动态 import（esm 需 .js 后缀）
    const rel = e.file.replace(/^\.\//, '').replace(/\.ts$/, '.js');
    const mod = (await import(new URL(rel, `file://${opts.baseDir}/`).href)) as Record<string, unknown>;
    const fn = mod[e.entry];
    // 两种入口形态（实测）：
    //  1. 函数：export function handler / createXxxHandler
    //  2. 类实例：export const defaultCreateDraftHandler = new CreateDraftHandler()（.handle 方法）
    // 入口形态自适应（2026-11-29 实测第三版）：
    // 139 个 handler 有三种形态，且**静态难以完美区分**（无参函数可能是工厂也可能是
    // 无参执行入口）。所以 preload 只做类型检查、不预调用；真正调用时自适应：
    //   - 执行入口：fn(input) → Result
    //   - 工厂：fn(input) 返回函数（input 被当 deps，键不同即等价默认）→ 再调一次
    //   - 类实例：.handle(input)
    // 不预调用的原因：对执行入口预调用会真的产生一次业务副作用。
    let bound: HandlerFn;
    if (typeof fn === 'function') {
      bound = async (input: unknown) => {
        const first = await (fn as HandlerFn).call(mod, input);
        if (typeof first === 'function') {
          return (first as HandlerFn)(input);
        }
        return first;
      };
    } else if (fn !== null && typeof fn === 'object' && typeof (fn as { handle?: unknown }).handle === 'function') {
      const inst = fn as { handle: (i: unknown) => unknown };
      bound = (input: unknown) => Promise.resolve(inst.handle(input));
    } else {
      return undefined;
    }
    cache.set(apiId, bound);
    return bound;
  }

  return {
    resolve(apiId: string): HandlerFn | undefined {
      // resolve 是同步的（server 调用点），未加载的返回 undefined → 上层给 501。
      // 起服时 preload() 保证 139 个全部已在 cache。
      return cache.get(apiId);
    },
    size(): number {
      return index.size;
    },
    apiIds(): string[] {
      return [...index.keys()].sort();
    },
    shapes(): Map<string, string> {
      return shapes;
    },
    unavailable(apiId: string): UnavailableReason | undefined {
      return blocked.get(apiId);
    },
    needsRepositoryIds(): string[] {
      return [...blocked.keys()].sort();
    },
    async preload() {
      const failed: Array<{ apiId: string; error: string }> = [];
      let loaded = 0;
      // 2026-11-30：原来是串行 for + await。每个 handler 首次 import 都要走
      // tsx/ESM 转换，合并后 95 个模块实测 ~40s（rest-alias 门禁的 10s hookTimeout
      // 必红，只能靠放宽超时掩盖）。改成**有上限的并发**：只是把"等 IO / 等转换"
      // 的时间叠起来，不增加总 CPU 工作量。
      // 并发数别放大：每个 handler 模块会各自拉起依赖图，全开（95 路）会顶爆内存；
      // 实测 8 路是耗时与内存的平衡点。
      const ids = [...index.keys()];
      const CONCURRENCY = 8;
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < ids.length) {
          const apiId = ids[cursor];
          cursor += 1;
          try {
            const fn = await load(apiId);
            if (fn) loaded += 1;
            else failed.push({ apiId, error: 'entry export is not a function' });
          } catch (err) {
            failed.push({ apiId, error: (err as Error).message.slice(0, 200) });
          }
        }
      };
      const lanes = Math.min(CONCURRENCY, ids.length);
      await Promise.all(Array.from({ length: lanes }, () => worker()));
      return { loaded, skipped: blocked.size, failed };
    },
  };
}
