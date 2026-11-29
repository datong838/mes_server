/**
 * binding-agents.test.ts —— T-Q4-tenant-binding（一租户一 SDKAppID）+ T-Q1-agent-account（一岗一号）。
 * 用临时目录造租户凭据文件，不依赖真实 .env。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TenantBindingError, describeBinding, resolveFromEnv, resolveFromTenantFile, loadAppJson,
} from '../tenant/registry.js';
import {
  AgentAccountError, assertCanJoinGroup, assertCanSpeak, freezeAccount, loadAgentRegistry,
} from '../agents/guard.js';
import accountsJson from '../agents/accounts.json';
import appJson from '../app.json';

const APP = 1600175729;
const SECRET = 'b'.repeat(32);

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'im-tenant-'));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('app.json（T-Q1-im-app 产物）', () => {
  it('含 xude→1600175729 映射、数据中心中国、体验版三条数字边界', () => {
    const a = appJson as unknown as {
      dataCenter: string; edition: { limits: Record<string, number> }; apps: Array<{ tenantId: string; sdkAppId: number }>;
    };
    expect(a.dataCenter).toBe('中国');
    expect(a.apps.find((x) => x.tenantId === 'xude')?.sdkAppId).toBe(1600175729);
    expect(a.edition.limits).toMatchObject({ maxUsersPerApp: 100, maxMembersPerGroup: 20, messageRoamingDays: 7 });
    // 只允许出现"密钥位置"的说明，不允许出现密钥字段或密钥值
    const dump = JSON.stringify(appJson);
    expect(dump).not.toMatch(/"secretKey"\s*:/);
    expect(dump).not.toMatch(/"IM_SECRETKEY"\s*:/);
    expect(dump).toContain('secretKeyLocation');
  });
});

describe('tenant/registry', () => {
  const app = appJson as unknown as { apps: Array<{ tenantId: string; sdkAppId: number }> };

  it('env 解析成功 → 返回绑定，describeBinding 不含密钥', () => {
    const b = resolveFromEnv('xude', {
      TENANT_ID: 'xude', IM_SDKAPPID: String(APP), IM_SECRETKEY: SECRET, IM_ADMIN_IDENTIFIER: 'administrator',
    } as NodeJS.ProcessEnv, app);
    expect(b).toMatchObject({ tenantId: 'xude', sdkAppId: APP, adminIdentifier: 'administrator' });
    expect(describeBinding(b).secretKey).toBe('***');
    expect(JSON.stringify(describeBinding(b))).not.toContain(SECRET);
  });

  it('租户未绑定 / SDKAppID 与 app.json 不一致 / 密钥占位符 → 各自报错', () => {
    expect(() => resolveFromEnv('nobody', { IM_SDKAPPID: String(APP), IM_SECRETKEY: SECRET } as NodeJS.ProcessEnv, app))
      .toThrow(TenantBindingError);
    expect(() => resolveFromEnv('xude', {
      TENANT_ID: 'xude', IM_SDKAPPID: '1400000000', IM_SECRETKEY: SECRET,
    } as NodeJS.ProcessEnv, app)).toThrow(/不一致/);
    expect(() => resolveFromEnv('xude', {
      TENANT_ID: 'xude', IM_SDKAPPID: String(APP), IM_SECRETKEY: 'replace_with_secretkey_from_console',
    } as NodeJS.ProcessEnv, app)).toThrow(/占位符/);
  });

  it('多租户文件：`.env.<tenant>` 可读；文件名写反（<tenant>.env）不读', () => {
    writeFileSync(join(dir, '.env.acme'), `IM_SDKAPPID=${APP}\nIM_SECRETKEY=${SECRET}\n`);
    writeFileSync(join(dir, 'acme.env'), `IM_SDKAPPID=${APP}\nIM_SECRETKEY=${SECRET}\n`);
    const app2 = { apps: [{ tenantId: 'acme', sdkAppId: APP }] };
    const b = resolveFromTenantFile('acme', dir, app2);
    expect(b.sdkAppId).toBe(APP);
    // 只有 acme.env（漏网命名）时，应因找不到 `.env.acme` 而失败
    rmSync(join(dir, '.env.acme'));
    expect(() => resolveFromTenantFile('acme', dir, app2)).toThrow(/缺少租户凭据文件/);
  });
});

describe('agents/guard（一岗一号）', () => {
  const reg = loadAgentRegistry(accountsJson);

  it('清单合法，账号均为 agent_ 前缀', () => {
    expect(reg.accounts.length).toBeGreaterThan(0);
    expect(reg.accounts.every((a) => a.identifier.startsWith('agent_'))).toBe(true);
  });

  it('智能体可发言；借用员工号 / 代他人发言 / 未登记 → 拒绝', () => {
    expect(assertCanSpeak(reg, 'agent_qa_assistant').displayName).toBe('质量助手');
    expect(() => assertCanSpeak(reg, 'm_E1024')).toThrow(/非智能体账号/);
    expect(() => assertCanSpeak(reg, 'agent_qa_assistant', { onBehalfOf: 'm_E1024' })).toThrow(/代他人发言/);
    expect(() => assertCanSpeak(reg, 'agent_ghost')).toThrow(/未登记/);
  });

  it('离岗冻结 → 不能发言、不能入群，但仍保留记录', () => {
    const frozen = freezeAccount(reg, 'agent_purchase_assistant');
    expect(frozen.kick).toEqual(['agent_purchase_assistant']);
    const acc = frozen.registry.accounts.find((a) => a.identifier === 'agent_purchase_assistant');
    expect(acc?.status).toBe('disabled');
    expect(acc?.displayName).toBe('采购助手');
    expect(() => assertCanSpeak(frozen.registry, 'agent_purchase_assistant')).toThrow(/已冻结/);
    expect(() => assertCanJoinGroup(frozen.registry, ['agent_purchase_assistant'])).toThrow(/不能入群/);
  });

  it('一岗两号（同部门同岗位名）→ DUPLICATE_POSITION', () => {
    expect(() => loadAgentRegistry({
      prefix: 'agent_',
      accounts: [
        { identifier: 'agent_a', displayName: '质量助手', ownerDept: 'quality', capabilities: [], status: 'enabled', boundAt: 'x' },
        { identifier: 'agent_b', displayName: '质量助手', ownerDept: 'quality', capabilities: [], status: 'enabled', boundAt: 'x' },
      ],
    })).toThrow(AgentAccountError);
  });
});
