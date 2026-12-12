import { describe, expect, it, vi } from 'vitest';
import {
  ProvisionError,
  addGroupMembers,
  createGroup,
  deleteGroupMembers,
  getGroupInfo,
  importAccount,
  redact,
  sendGroupMessage,
  type ProvisionDeps,
} from './provision.js';

function depsWith(reply: (url: string, init: RequestInit) => Promise<Response>): ProvisionDeps {
  return {
    sdkAppId: 1600175729,
    secretKey: 'test-secret-not-real',
    adminIdentifier: 'administrator',
    now: () => 1700000000,
    fetchImpl: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      return reply(String(input), init ?? {});
    }) as unknown as typeof fetch,
  };
}

function jsonResponse(obj: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => obj,
  } as Response;
}

describe('provision: 脱敏', () => {
  it('抹掉 usersig 与 secretKey', () => {
    const raw = 'url?usersig=abc123&x=1 secretKey=topsecret';
    const out = redact(raw);
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('topsecret');
    expect(out).toContain('usersig=***');
    expect(out).toContain('secretKey=***');
  });
});

describe('provision: importAccount', () => {
  it('带昵称导入，URL 用管理员签名且不含明文密钥', async () => {
    let seenUrl = '';
    let seenBody = '';
    const d = depsWith(async (url, init) => {
      seenUrl = url;
      seenBody = String(init.body);
      return jsonResponse({ ActionStatus: 'OK', ErrorCode: 0 });
    });
    const changed = await importAccount(d, { identifier: 'm_140101001', nick: '刘海峰' });
    expect(changed).toBe(true);
    expect(seenUrl).toContain('/v4/im_open_login_svc/account_import');
    expect(seenUrl).not.toContain('topsecret');
    expect(seenUrl).not.toContain('secretKey=');
    expect(JSON.parse(seenBody)).toEqual({ Identifier: 'm_140101001', Nick: '刘海峰' });
  });

  it('空 identifier 被拒', async () => {
    const d = depsWith(async () => jsonResponse({ ActionStatus: 'OK', ErrorCode: 0 }));
    await expect(importAccount(d, { identifier: '   ' })).rejects.toThrow(ProvisionError);
  });
});

describe('provision: createGroup', () => {
  it('建群成功回 groupId', async () => {
    let seenBody = '';
    const d = depsWith(async (_url, init) => {
      seenBody = String(init.body);
      return jsonResponse({ ActionStatus: 'OK', ErrorCode: 0, GroupId: '@RGM#finance001' });
    });
    const r = await createGroup(d, {
      name: '财务协作群',
      type: 'Public',
      members: [{ identifier: 'm_240424011' }, { identifier: 'm_211117050' }],
    });
    expect(r).toEqual({ groupId: '@RGM#finance001', created: true });
    const body = JSON.parse(seenBody);
    // 腾讯云 REST 真字段是 Type；曾误用 GroupType → 10004 require Type（单测桩看不出）
    expect(body.Type).toBe('Public');
    expect(body.GroupType).toBeUndefined();
    expect(body.MemberList).toHaveLength(2);
  });

  it('群已存在（10021）幂等返回', async () => {
    const d = depsWith(async () => jsonResponse({ ActionStatus: 'FAIL', ErrorCode: 10021, ErrorInfo: 'group exists', GroupId: '@RGM#finance001' }));
    const r = await createGroup(d, { name: '财务协作群' });
    expect(r).toEqual({ groupId: '@RGM#finance001', created: false });
  });

  it('空群名被拒', async () => {
    const d = depsWith(async () => jsonResponse({ ActionStatus: 'OK', ErrorCode: 0 }));
    await expect(createGroup(d, { name: '' })).rejects.toThrow(ProvisionError);
  });
});

describe('provision: addGroupMembers', () => {
  it('加人幂等：空列表不发请求', async () => {
    const fn = vi.fn(async () => jsonResponse({ ActionStatus: 'OK', ErrorCode: 0 }));
    const d = depsWith(fn);
    const r = await addGroupMembers(d, '@RGM#x', []);
    expect(r).toEqual({ added: [], alreadyPresent: [] });
    expect(fn).not.toHaveBeenCalled();
  });

  it('已在群（10025）视为已存在', async () => {
    const d = depsWith(async () => jsonResponse({ ActionStatus: 'FAIL', ErrorCode: 10025, ErrorInfo: 'already in group' }));
    const r = await addGroupMembers(d, '@RGM#x', [{ identifier: 'm_1' }, { identifier: 'm_2' }]);
    expect(r.alreadyPresent).toEqual(['m_1', 'm_2']);
    expect(r.added).toEqual([]);
  });

  it('上游错误抛 ProvisionError 且带 code', async () => {
    const d = depsWith(async () => jsonResponse({ ActionStatus: 'FAIL', ErrorCode: 10015, ErrorInfo: 'group not found' }));
    await expect(addGroupMembers(d, '@RGM#x', [{ identifier: 'm_1' }])).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      upstreamCode: 10015,
    });
  });
});

describe('provision: sendGroupMessage', () => {
  it('往真实群发文本消息并回 msgSeq', async () => {
    let seenBody = '';
    const d = depsWith(async (_url, init) => {
      seenBody = String(init.body);
      return jsonResponse({ ActionStatus: 'OK', ErrorCode: 0, MsgSeq: 7, MsgId: 'msg_abc' });
    });
    const r = await sendGroupMessage(d, { groupId: '@TGS#x', text: '请核对本月成本', fromAccount: 'administrator' });
    expect(r).toEqual({ msgSeq: 7, msgId: 'msg_abc', groupId: '@TGS#x' });
    const body = JSON.parse(seenBody);
    expect(body.GroupId).toBe('@TGS#x');
    expect(body.MsgBody).toEqual([{ MsgType: 'TIMTextElem', MsgContent: { Text: '请核对本月成本' } }]);
    expect(body.MsgType).toBeUndefined();
    expect(body.From_Account).toBe('administrator');
  });

  it('空文本被拒', async () => {
    const d = depsWith(async () => jsonResponse({ ActionStatus: 'OK', ErrorCode: 0 }));
    await expect(sendGroupMessage(d, { groupId: '@TGS#x', text: '' })).rejects.toThrow(ProvisionError);
  });
});

describe('provision: deleteGroupMembers / getGroupInfo', () => {
  it('删人返回标识符列表', async () => {
    const d = depsWith(async () => jsonResponse({ ActionStatus: 'OK', ErrorCode: 0 }));
    expect(await deleteGroupMembers(d, '@RGM#x', ['m_1', '', 'm_2'])).toEqual(['m_1', 'm_2']);
  });

  it('查群返回成员与昵称', async () => {
    const d = depsWith(async () => jsonResponse({
      ActionStatus: 'OK',
      ErrorCode: 0,
      GroupInfo: [{
        GroupId: '@RGM#x',
        Name: '财务协作群',
        Type: 'Public',
        MemberNum: 2,
        MemberList: [
          { Member_Account: 'administrator', Role: 'Owner' },
          { Member_Account: 'm_240424011', Nick: '徐沁琳' },
        ],
      }],
    }));
    const info = await getGroupInfo(d, ['@RGM#x']);
    expect(info).toHaveLength(1);
    expect(info[0].name).toBe('财务协作群');
    expect(info[0].members.map((m) => m.identifier)).toEqual(['administrator', 'm_240424011']);
    expect(info[0].members[1].nick).toBe('徐沁琳');
  });
});
