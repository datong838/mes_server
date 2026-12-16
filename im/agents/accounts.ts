/**
 * agents/accounts.ts —— 智能体 IM 账号清单读取（一岗一号，冻结态判定）。
 *
 * 从 http/routes.ts 抽出：账号清单属于 agents 域，路由层不应直接碰 accounts.json 路径。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AccountRow {
  agentId: string;
  frozen: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

let cachedAccounts: AccountRow[] | undefined;

export function loadAccounts(): AccountRow[] {
  if (cachedAccounts !== undefined) return cachedAccounts;
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), 'accounts.json');
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { accounts?: unknown };
    const list = Array.isArray(raw.accounts) ? raw.accounts : [];
    cachedAccounts = list
      .filter(isRecord)
      .filter((a) => typeof a.identifier === 'string' && a.identifier.length > 0)
      .map((a) => ({ agentId: a.identifier as string, frozen: a.status !== 'enabled' }));
  } catch {
    cachedAccounts = [];
  }
  return cachedAccounts;
}
