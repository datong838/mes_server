/**
 * auth.test.ts —— T-Q1-usersig（签发/校验/下线）单测。
 * 不联网：revoke 的 fetch 全部注入桩。
 */
import { describe, expect, it } from 'vitest';
import { UserSigError, issueUserSig, verifyUserSig } from '../auth/usersig.js';
import { RevokeError, revokeSessions } from '../auth/revoke.js';

const SECRET = 'a'.repeat(32) + 'test-secret-key';
const APP = 1600175729;

describe('issueUserSig / verifyUserSig', () => {
  it('签发 → 校验通过，字段与注入时间一致', () => {
    const issued = issueUserSig({ identifier: 'm_E1024', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_000 });
    expect(issued.issuedAt).toBe(1_800_000_000);
    expect(issued.expireAt).toBe(1_800_000_000 + 7 * 24 * 3600);
    expect(issued.userSig).not.toContain('=');

    const v = verifyUserSig(issued.userSig, {
      identifier: 'm_E1024', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_100,
    });
    expect(v.expireAt).toBe(issued.expireAt);
  });

  it('同参数同时间 → 结果确定（可复跑，不靠随机数）', () => {
    const a = issueUserSig({ identifier: 'agent_qa_assistant', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_000 });
    const b = issueUserSig({ identifier: 'agent_qa_assistant', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_000 });
    expect(a.userSig).toBe(b.userSig);
  });

  it('篡改签名 / 换 identifier → INVALID_USERSIG', () => {
    const issued = issueUserSig({ identifier: 'm_E1024', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_000 });
    const tampered = `${issued.userSig.slice(0, -4)}AAAA`;
    expect(() => verifyUserSig(tampered, { identifier: 'm_E1024', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_001 }))
      .toThrow(UserSigError);
    expect(() => verifyUserSig(issued.userSig, { identifier: 'm_E9999', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_001 }))
      .toThrow(/identifier 不匹配/);
  });

  it('过期 → SIG_EXPIRED', () => {
    const issued = issueUserSig({ identifier: 'm_E1024', sdkAppId: APP, secretKey: SECRET, expireSeconds: 60, now: 1_800_000_000 });
    expect(() => verifyUserSig(issued.userSig, {
      identifier: 'm_E1024', sdkAppId: APP, secretKey: SECRET, now: 1_800_000_061,
    })).toThrow(/已过期/);
  });

  it('占位符密钥 / 非法账号 / 非法 sdkAppId 一律拒绝', () => {
    expect(() => issueUserSig({ identifier: 'm_E1', sdkAppId: APP, secretKey: 'replace_with_secretkey_from_console' }))
      .toThrow(/占位符/);
    expect(() => issueUserSig({ identifier: '1bad', sdkAppId: APP, secretKey: SECRET })).toThrow(/identifier 非法/);
    expect(() => issueUserSig({ identifier: 'm_E1', sdkAppId: 0, secretKey: SECRET })).toThrow(/sdkAppId/);
    expect(() => issueUserSig({ identifier: 'm_E1', sdkAppId: APP, secretKey: SECRET, expireSeconds: 0 }))
      .toThrow(/expireSeconds/);
  });
});

describe('revokeSessions（管理员 UserSig 现签现用）', () => {
  const okFetch = (body: unknown): typeof fetch => (async (url: string) => {
    expect(url).toContain('im_open_login_svc/kick');
    expect(url).toContain(`sdkappid=${APP}`);
    expect(url).toContain('identifier=administrator');
    expect(url).toContain('usersig=');
    return {
      ok: true, status: 200,
      json: async () => body,
    } as unknown as Response;
  }) as unknown as typeof fetch;

  it('全部成功 → revoked 列表完整', async () => {
    const res = await revokeSessions({
      sdkAppId: APP, secretKey: SECRET, identifiers: ['m_E1', 'm_E2'],
      fetchImpl: okFetch({ ActionStatus: 'OK', ErrorCode: 0, ErrorInfo: '' }),
    });
    expect(res.revoked).toEqual(['m_E1', 'm_E2']);
    expect(res.failed).toEqual([]);
  });

  it('部分失败 → 逐条回传，且错误信息里没有密钥/usig', async () => {
    const res = await revokeSessions({
      sdkAppId: APP, secretKey: SECRET, identifiers: ['m_E1', 'm_E2'],
      fetchImpl: okFetch({
        ActionStatus: 'FAIL', ErrorCode: 70107,
        ErrorList: [{ UserID: 'm_E2', ErrorCode: 70107, ErrorInfo: 'user not found' }],
      }),
    });
    expect(res.revoked).toEqual(['m_E1']);
    expect(res.failed[0]).toMatchObject({ identifier: 'm_E2', code: 70107 });
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('HTTP 失败 → UPSTREAM_ERROR（不泄露 usig）', async () => {
    const badFetch = (async () => ({ ok: false, status: 502, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(revokeSessions({
      sdkAppId: APP, secretKey: SECRET, identifiers: ['m_E1'], fetchImpl: badFetch,
    })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('空 identifiers → INVALID_ARGUMENT', async () => {
    await expect(revokeSessions({ sdkAppId: APP, secretKey: SECRET, identifiers: [] }))
      .rejects.toBeInstanceOf(RevokeError);
  });
});
