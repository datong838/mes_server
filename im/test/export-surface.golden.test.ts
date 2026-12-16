/**
 * export-surface.golden.test.ts —— cloud/im 对外导出符号冻结核对（波 0 基线）。
 *
 * 重构只允许“搬内部结构/新增模块”，不允许丢失或改名既有公开导出。
 * 若确需变更导出，必须显式更新本快照并在提交说明中写明（属于契约变更而非重构）。
 */
import { describe, expect, it } from 'vitest';

const MODULES = [
  '../http/routes.ts',
  '../poll/fetch.ts',
  '../poll/messages.ts',
  '../auth/usersig.ts',
  '../send/api.ts',
  '../send/templates.ts',
  '../filter/scan.ts',
  '../archive/pump.ts',
  '../archive/store/sql.ts',
  '../group/provision.ts',
  '../group/idmap.ts',
  '../group/member-sync.ts',
  '../group/model.ts',
  '../agents/guard.ts',
] as const;

describe('cloud/im 导出符号冻结', () => {
  for (const path of MODULES) {
    it(`${path} 导出符号不漂移`, async () => {
      const mod = (await import(path)) as Record<string, unknown>;
      expect(Object.keys(mod).sort()).toMatchSnapshot();
    });
  }
});
