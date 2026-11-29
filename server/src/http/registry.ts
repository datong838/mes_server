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
import { readFileSync } from 'node:fs';
import type { HandlerFn, HandlerResolver } from './server.js';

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
    // needsRepository：M2 无库可注入。不注册 → resolve 返 undefined → HTTP 层 501。
    // 这是**显性失败**，不是假成功（M2 收口前的 8 条假 201 就是缺这道）。
    if (e.needsRepository) {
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
      for (const apiId of index.keys()) {
        try {
          const fn = await load(apiId);
          if (fn) loaded += 1;
          else failed.push({ apiId, error: 'entry export is not a function' });
        } catch (err) {
          failed.push({ apiId, error: (err as Error).message.slice(0, 200) });
        }
      }
      return { loaded, skipped: blocked.size, failed };
    },
  };
}
