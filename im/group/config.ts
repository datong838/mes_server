/**
 * group/config.ts —— 群映射与试点群成员配置读取（group-map.json / pilot-groups.json）。
 *
 * 从前 http/routes.ts 的 GET /api/im/groups 里抽出：读 group 自己的配置文件
 * 属于 group 域，路由 handler 只消费归一化结果，不再关心文件布局。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface GroupMapEntry {
  groupId: string;
  visualName?: string;
  name: string;
  members?: string[];
}

export interface GroupMapState {
  updatedAt?: string;
  tenantId?: string;
  groups?: Record<string, GroupMapEntry>;
}

export interface PilotGroupsConfig {
  groups?: Array<{ members?: Array<{ identifier: string; nick?: string }> }>;
}

/** 读群映射主文件；文件缺失/非法 JSON 会抛错，由调用方转 503 GROUP_MAP_UNAVAILABLE。 */
export function readGroupMapState(): GroupMapState {
  const file = join(dirname(fileURLToPath(import.meta.url)), 'group-map.json');
  return JSON.parse(readFileSync(file, 'utf8')) as GroupMapState;
}

/** 读试点群成员昵称映射；读失败不影响群映射主功能，返回空表（姓名回退为 identifier）。 */
export function readPilotMemberNames(): Record<string, string> {
  const memberNames: Record<string, string> = {};
  try {
    const configFile = join(dirname(fileURLToPath(import.meta.url)), 'pilot-groups.json');
    const config = JSON.parse(readFileSync(configFile, 'utf8')) as PilotGroupsConfig;
    for (const g of config.groups ?? []) {
      for (const m of g.members ?? []) {
        if (m.identifier && m.nick) memberNames[m.identifier] = m.nick;
      }
    }
  } catch {
    // 配置读取失败不影响群映射主功能，姓名回退为 identifier
  }
  return memberNames;
}
