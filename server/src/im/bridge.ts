/**
 * im/bridge.ts —— 把 cloud/im 的 HTTP 路由接进 server。
 *
 * 为什么动态加载：cloud/im 与 cloud/server 是两个独立的 TS 工程
 * （server rootDir=src，静态 import ../im 会触发 TS6059，且 im 侧用 import.meta）。
 * 参照 registry.ts 加载 handler 的做法，用运行期 URL 导入；
 * 加载失败**不阻塞起服**，但会在日志里显性提示（IM 端点返回 404 而非假装可用）。
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface ImRoutesLike {
  handle(req: unknown, res: unknown, path: string): Promise<boolean>;
  pullOnce?(groupIds?: string[], opts?: { pageSize?: number; maxPagesPerGroup?: number }): Promise<unknown>;
}

interface ImRoutesModule {
  createImRoutes?: (options?: Record<string, unknown>) => ImRoutesLike;
}

export interface ImBridgeResult {
  routes: ImRoutesLike | null;
  /** 加载失败原因（成功时为 null） */
  problem: string | null;
  /** 实际加载到的文件（排障用） */
  loadedFrom: string | null;
}

export async function createImBridge(
  cloudRoot: string,
  options: Record<string, unknown> = {},
): Promise<ImBridgeResult> {
  const candidates = ['im/http/routes.ts', 'im/http/routes.js', 'im/dist/http/routes.js'];
  const problems: string[] = [];

  for (const rel of candidates) {
    const file = join(cloudRoot, rel);
    try {
      const mod = (await import(pathToFileURL(file).href)) as ImRoutesModule;
      if (typeof mod.createImRoutes !== 'function') {
        problems.push(`${rel}: 未导出 createImRoutes`);
        continue;
      }
      return { routes: mod.createImRoutes(options), problem: null, loadedFrom: file };
    } catch (error) {
      problems.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { routes: null, problem: problems.join(' | '), loadedFrom: null };
}
