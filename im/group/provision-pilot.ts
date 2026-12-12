/**
 * provision-pilot.ts —— 按 pilot-groups.json 建演练群（可重复执行）。
 *
 * 用法（在 cloud/ 下）：
 *   ./server/node_modules/.bin/tsx im/group/provision-pilot.ts            # 建群 + 加人（enabled=true）
 *   ./server/node_modules/.bin/tsx im/group/provision-pilot.ts --dry-run  # 只打印计划，不调 IM
 *   ./server/node_modules/.bin/tsx im/group/provision-pilot.ts --verify   # 只查群成员现状
 *
 * 凭证从 cloud/im/.env 或进程环境读取；群 ID 回写到 cloud/im/group/group-map.json。
 * 幂等：已有 groupId 复用；成员已存在不报错。用户手工在群里剔除人后，
 * 如需强制恢复，用 --restore-members 重新 add。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addGroupMembers,
  createGroup,
  deleteGroupMembers,
  getGroupInfo,
  importAccount,
  renameGroup,
  type ProvisionDeps,
} from './provision.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const IM_DIR = HERE; // 本文件就在 cloud/im/group/
const CONFIG = resolve(IM_DIR, 'pilot-groups.json');
const STATE = resolve(IM_DIR, 'group-map.json');
const ENV_FILE = resolve(IM_DIR, '..', '.env');

interface Member {
  identifier: string;
  nick: string;
  role?: string;
}
interface GroupDef {
  key: string;
  /** 视觉稿示意名（前端联动锚点对应名，不改成它） */
  name: string;
  /** 线上真实组织名（IM 群显示名） */
  realName?: string;
  dept: string;
  enabled: boolean;
  members: Member[];
}
interface Config {
  tenantId: string;
  stateFile: string;
  groups: GroupDef[];
}
interface State {
  updatedAt: string;
  tenantId: string;
  groups: Record<string, {
    groupId: string;
    /** 视觉稿示意名 */
    visualName: string;
    /** 线上真实名 */
    name: string;
    members: string[];
  }>;
}

function loadEnv(): void {
  if (!existsSync(ENV_FILE)) return;
  const text = readFileSync(ENV_FILE, 'utf8');
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    if (process.env[key] === undefined && !key.startsWith('#')) {
      process.env[key] = value.replace(/^['"]|['"]$/g, '');
    }
  }
}

function readDeps(): ProvisionDeps {
  const sdkAppId = Number(process.env.IM_SDKAPPID ?? 0);
  const secretKey = process.env.IM_SECRETKEY ?? '';
  if (!Number.isInteger(sdkAppId) || sdkAppId <= 0 || secretKey.length === 0) {
    throw new Error('缺少 IM_SDKAPPID / IM_SECRETKEY（检查 cloud/im/.env）');
  }
  return {
    sdkAppId,
    secretKey,
    adminIdentifier: process.env.IM_ADMIN_IDENTIFIER ?? 'administrator',
  };
}

function readState(tenantId: string): State {
  if (!existsSync(STATE)) return { updatedAt: '', tenantId, groups: {} };
  const parsed = JSON.parse(readFileSync(STATE, 'utf8')) as State;
  return parsed.tenantId === tenantId ? parsed : { updatedAt: '', tenantId, groups: {} };
}

function saveState(state: State): void {
  state.updatedAt = new Date().toISOString();
  writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function main(): Promise<void> {
  loadEnv();
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const verifyOnly = args.has('--verify');
  const restore = args.has('--restore-members');
  const config = JSON.parse(readFileSync(CONFIG, 'utf8')) as Config;
  const state = readState(config.tenantId);

  const targets = config.groups.filter((g) => g.enabled);
  console.log(` tenant=${config.tenantId}  待处理群=${targets.length}（配置共 ${config.groups.length} 群）`);
  if (dryRun) {
    for (const g of targets) {
      console.log(`  [dry] ${g.name} ← ${g.members.map((m) => `${m.nick}(${m.identifier})`).join(', ') || '（无成员）'}`);
    }
    return;
  }

  const deps = readDeps();

  if (verifyOnly) {
    for (const g of targets) {
      const rec = state.groups[g.key];
      if (rec === undefined) {
        console.log(`  ${g.name}: 未建（state 无 groupId）`);
        continue;
      }
      const list = await getGroupInfo(deps, [rec.groupId]);
      const info = list[0];
      if (info === undefined) {
        console.log(`  ${g.name}: ${rec.groupId} 查询无结果`);
        continue;
      }
      const actual = info.members.map((m) => m.identifier);
      const expected = g.members.map((m) => m.identifier);
      const missing = expected.filter((id) => !actual.includes(id));
      const extra = actual.filter((id) => !expected.includes(id) && id !== (deps.adminIdentifier ?? 'administrator'));
      console.log(`  ${g.name}: ${rec.groupId} 成员=${actual.length} 缺=[${missing.join(',')}] 多=[${extra.join(',')}]`);
    }
    return;
  }

  for (const g of targets) {
    // 1) 导入/更新每个成员的昵称（清洗后姓名，不含敏感信息）
    for (const m of g.members) {
      try {
        await importAccount(deps, { identifier: m.identifier, nick: m.nick });
      } catch (e) {
        console.error(`  ! ${g.name} 导入账号 ${m.identifier} 失败: ${(e as Error).message}`);
      }
    }

    // 2) 建群或复用；IM 群名用线上真实组织名（realName），示意名只在映射表保留
    const realName = g.realName ?? g.name;
    let groupId = state.groups[g.key]?.groupId;
    let created = false;
    if (groupId === undefined) {
      const r = await createGroup(deps, {
        name: realName,
        type: 'Private',
        introduction: `${g.dept}｜演练群（IM 试点，视觉稿示意名：${g.name}）`,
        members: g.members.map((m) => ({ identifier: m.identifier })),
      });
      groupId = r.groupId;
      created = r.created;
    } else {
      // 已建的群：把示意名改成真实名（幂等重跑，用户若在 IM 里手动改过名会被纠正回来）
      await renameGroup(deps, groupId, realName);
    }

    // 3) 加人（幂等）；--restore-members 时先删掉不在清单里的人
    const expected = g.members.map((m) => m.identifier);
    if (restore) {
      const list = await getGroupInfo(deps, [groupId]);
      const actual = list[0]?.members.map((m) => m.identifier) ?? [];
      const extra = actual.filter((id) => !expected.includes(id) && id !== (deps.adminIdentifier ?? 'administrator'));
      if (extra.length > 0) await deleteGroupMembers(deps, groupId, extra);
    }
    const added = await addGroupMembers(deps, groupId, g.members.map((m) => ({ identifier: m.identifier })));

    state.groups[g.key] = {
      groupId,
      visualName: g.name,
      name: realName,
      members: expected,
    };
    console.log(`  ${created ? '+' : '='} ${g.key}「${realName}」(视觉稿:${g.name}): ${groupId}  新增成员=${added.added.length} 已在群=${added.alreadyPresent.length}`);
  }
  saveState(state);
  console.log(` 群映射已写入 ${STATE}`);
}

main().catch((e) => {
  console.error('provision-pilot 失败:', (e as Error).message);
  process.exitCode = 1;
});
