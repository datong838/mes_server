/**
 * revoke.ts —— T-Q1-usersig 第二产物：IM 会话下线（离职/换机/风控）。
 *
 * 用 App 管理员 UserSig 调 REST `im_open_login_svc/kick`，把指定 IM 账号踢下线，
 * 该账号后续消息将无法接收（再登录需要重新签发 UserSig）。
 *
 * 三条纪律：
 *   · 管理员 UserSig **现签现用**（expire 60s），不缓存、不落盘；
 *   · 任何错误信息里都不得出现 secretKey / adminUserSig（只回操作者 identifier 与 TIM 错误码）；
 *   · fetch 可注入，单测不联网。
 */
import { issueUserSig, type UserSigError } from './usersig.js';

const KICK_URL = 'https://console.tim.qq.com/v4/im_open_login_svc/kick';

export class RevokeError extends Error {
  readonly code: 'INVALID_ARGUMENT' | 'UPSTREAM_ERROR' | 'NETWORK_ERROR';
  readonly upstreamCode?: number;

  constructor(code: RevokeError['code'], message: string, upstreamCode?: number) {
    super(message);
    this.name = 'RevokeError';
    this.code = code;
    this.upstreamCode = upstreamCode;
  }
}

export interface RevokeInput {
  sdkAppId: number;
  /** 应用密钥（仅内存） */
  secretKey: string;
  /** App 管理员账号，默认 administrator */
  adminIdentifier?: string;
  /** 要下线的 IM 账号 */
  identifiers: string[];
  fetchImpl?: typeof fetch;
  now?: number;
}

export interface RevokeResult {
  revoked: string[];
  failed: Array<{ identifier: string; code: number; message: string }>;
}

/** 把 UserSig 从任何字符串里抹掉，避免错误信息泄露凭据。 */
function redact(text: string): string {
  return text.replace(/usersig=[^&\s]+/gi, 'usersig=***').replace(/TLS\.sig=[^\n]+/g, 'TLS.sig=***');
}

export async function revokeSessions(input: RevokeInput): Promise<RevokeResult> {
  const ids = (input.identifiers ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0);
  if (ids.length === 0) throw new RevokeError('INVALID_ARGUMENT', 'identifiers 不能为空');
  const admin = input.adminIdentifier ?? 'administrator';

  let adminSig: string;
  try {
    adminSig = issueUserSig({
      identifier: admin,
      sdkAppId: input.sdkAppId,
      secretKey: input.secretKey,
      expireSeconds: 60,
      now: input.now,
    }).userSig;
  } catch (e) {
    const err = e as UserSigError;
    throw new RevokeError('INVALID_ARGUMENT', `管理员 UserSig 签发失败：${err.code}`);
  }

  const random = Math.floor(Math.random() * 4294967295);
  const url = `${KICK_URL}?sdkappid=${input.sdkAppId}&identifier=${encodeURIComponent(admin)}`
    + `&usersig=${encodeURIComponent(adminSig)}&random=${random}&contenttype=json`;

  const doFetch = input.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ UserID: ids }),
    });
  } catch (e) {
    throw new RevokeError('NETWORK_ERROR', `调用 IM kick 失败：${redact((e as Error).message)}`);
  }

  if (!res.ok) {
    throw new RevokeError('UPSTREAM_ERROR', `IM kick HTTP ${res.status}`);
  }
  const json = await res.json() as {
    ActionStatus?: string; ErrorCode?: number; ErrorInfo?: string;
    ErrorList?: Array<{ UserID: string; ErrorCode: number; ErrorInfo: string }>;
  };
  const code = Number(json.ErrorCode ?? -1);
  if (json.ActionStatus !== 'OK' || code !== 0) {
    // 部分失败时 TIM 会带 ErrorList，逐条回传但绝不回传 usersig
    const failed = (json.ErrorList ?? []).map((x) => ({
      identifier: x.UserID, code: x.ErrorCode, message: redact(x.ErrorInfo ?? ''),
    }));
    if (failed.length > 0) return { revoked: ids.filter((id) => !failed.some((f) => f.identifier === id)), failed };
    throw new RevokeError('UPSTREAM_ERROR', redact(`IM kick 失败：${json.ActionStatus ?? 'UNKNOWN'}/${code} ${json.ErrorInfo ?? ''}`), code);
  }

  return { revoked: ids, failed: [] };
}
