/**
 * usersig.ts —— T-Q1-usersig：UserSig 签发与校验（TLSSigAPIv2，服务端专用）。
 *
 * 为什么必须自己在服务端签：SecretKey 只允许存在于服务端内存（见 cloud/im/env.md）。
 * 桌面端只拿到 SDKAppID 与服务端签好的 UserSig；SecretKey 一步都不出服务端。
 *
 * 算法（腾讯云官方 TLSSigAPIv2，v2.0）：
 *   1. 待签串 = `TLS.ver=2.0\nTLS.identifier=<userId>\nTLS.sdkappid=<num>\nTLS.time=<now>\nTLS.expire=<sec>\n`
 *   2. sig = base64(HMAC-SHA256(secretKey, 待签串))
 *   3. 完整串 = 待签串 + `TLS.sig=<sig>\n`
 *   4. userSig = base64URL(完整串)（去掉 `=` 填充，`+`→`-`、`/`→`_`）
 *
 * 本文件只做纯函数 + 明确的错误类型，方便单测；不读 .env（由 registry 注入凭据）。
 */
import { createHmac } from 'node:crypto';

export class UserSigError extends Error {
  readonly code:
    | 'INVALID_ARGUMENT'
    | 'INVALID_SECRET'
    | 'INVALID_USERSIG'
    | 'SIG_EXPIRED';

  constructor(code: UserSigError['code'], message: string) {
    super(message);
    this.name = 'UserSigError';
    this.code = code;
  }
}

/** IM 账号命名纪律：员工 `m_` + 工号；智能体 `agent_` + 角色（见 01 设计 §2.3）。 */
export const IDENTIFIER_RULES = {
  staffPrefix: 'm_',
  agentPrefix: 'agent_',
  maxLength: 32,
  pattern: /^[A-Za-z][A-Za-z0-9_-]{0,31}$/,
};

export interface IssueOptions {
  /** IM 账号（identifier），不是 MES 用户 ID */
  identifier: string;
  sdkAppId: number;
  /** 应用密钥；只从服务端内存传入 */
  secretKey: string;
  /** 有效期（秒），默认 7 天；上限由调用方按业务控制 */
  expireSeconds?: number;
  /** 签发时刻（秒级），测试可注入 */
  now?: number;
}

export interface IssuedUserSig {
  userSig: string;
  identifier: string;
  sdkAppId: number;
  issuedAt: number;
  expireAt: number;
}

function b64url(input: Buffer): string {
  return input.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function assertIdentifier(identifier: string): void {
  if (typeof identifier !== 'string' || identifier.length === 0) {
    throw new UserSigError('INVALID_ARGUMENT', 'identifier 不能为空');
  }
  if (!IDENTIFIER_RULES.pattern.test(identifier)) {
    throw new UserSigError('INVALID_ARGUMENT', `identifier 非法（须字母开头、仅字母数字_-）：${identifier}`);
  }
  if (identifier.length > IDENTIFIER_RULES.maxLength) {
    throw new UserSigError('INVALID_ARGUMENT', `identifier 超过 ${IDENTIFIER_RULES.maxLength} 字符`);
  }
}

/** 签发 UserSig（纯函数，无 IO）。 */
export function issueUserSig(o: IssueOptions): IssuedUserSig {
  assertIdentifier(o.identifier);
  if (!Number.isInteger(o.sdkAppId) || o.sdkAppId <= 0) {
    throw new UserSigError('INVALID_ARGUMENT', 'sdkAppId 必须是正整数');
  }
  if (typeof o.secretKey !== 'string' || o.secretKey.length < 16) {
    // 占位符也在这里被拦住（`replace_with_secretkey_from_console` 长度够，故另判前缀）
    throw new UserSigError('INVALID_SECRET', 'secretKey 缺失或长度不足');
  }
  if (o.secretKey.startsWith('replace_with_')) {
    throw new UserSigError('INVALID_SECRET', 'secretKey 仍是占位符，未填真实值');
  }
  const expire = o.expireSeconds ?? 7 * 24 * 3600;
  if (!Number.isInteger(expire) || expire <= 0 || expire > 30 * 24 * 3600) {
    throw new UserSigError('INVALID_ARGUMENT', 'expireSeconds 必须是 1..2592000 的整数');
  }

  const now = o.now ?? Math.floor(Date.now() / 1000);
  const plain =
    `TLS.ver=2.0\n` +
    `TLS.identifier=${o.identifier}\n` +
    `TLS.sdkappid=${o.sdkAppId}\n` +
    `TLS.time=${now}\n` +
    `TLS.expire=${expire}\n`;
  const sig = createHmac('sha256', o.secretKey).update(plain, 'utf8').digest('base64');
  const full = `${plain}TLS.sig=${sig}\n`;

  return {
    userSig: b64url(Buffer.from(full, 'utf8')),
    identifier: o.identifier,
    sdkAppId: o.sdkAppId,
    issuedAt: now,
    expireAt: now + expire,
  };
}

/**
 * 校验 UserSig（自己签的才认；用于排障与本服务内部回环，不替代 IM 服务端校验）。
 * 不合法/被篡改 → INVALID_USERSIG；过期 → SIG_EXPIRED。
 */
export function verifyUserSig(userSig: string, o: { identifier: string; sdkAppId: number; secretKey: string; now?: number }): IssuedUserSig {
  if (typeof userSig !== 'string' || userSig.length === 0) {
    throw new UserSigError('INVALID_ARGUMENT', 'userSig 不能为空');
  }
  const padded = userSig.replace(/-/g, '+').replace(/_/g, '/');
  const plain = Buffer.from(padded, 'base64').toString('utf8');

  const grab = (key: string): string | undefined => {
    const m = new RegExp(`^${key}=(.*)$`, 'm').exec(plain);
    return m?.[1];
  };
  if (grab('TLS.ver') !== '2.0') throw new UserSigError('INVALID_USERSIG', '版本不是 2.0');
  if (grab('TLS.identifier') !== o.identifier) throw new UserSigError('INVALID_USERSIG', 'identifier 不匹配');
  if (grab('TLS.sdkappid') !== String(o.sdkAppId)) throw new UserSigError('INVALID_USERSIG', 'sdkappid 不匹配');

  const time = Number(grab('TLS.time'));
  const expire = Number(grab('TLS.expire'));
  const sig = grab('TLS.sig');
  if (!sig || !Number.isFinite(time) || !Number.isFinite(expire)) {
    throw new UserSigError('INVALID_USERSIG', '缺少 TLS.time / TLS.expire / TLS.sig');
  }

  const plainForSign =
    `TLS.ver=2.0\n` +
    `TLS.identifier=${o.identifier}\n` +
    `TLS.sdkappid=${o.sdkAppId}\n` +
    `TLS.time=${time}\n` +
    `TLS.expire=${expire}\n`;
  const expect = createHmac('sha256', o.secretKey).update(plainForSign, 'utf8').digest('base64');
  if (expect !== sig) throw new UserSigError('INVALID_USERSIG', '签名不匹配（被篡改或密钥不对）');

  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (now > time + expire) throw new UserSigError('SIG_EXPIRED', `已过期（签发 ${time}，有效期 ${expire}s）`);

  return { userSig, identifier: o.identifier, sdkAppId: o.sdkAppId, issuedAt: time, expireAt: time + expire };
}

/* ==================================================================== */
/* 便捷签发入口（send/api 等上层用它，不关心 tenantId / 凭据来源）        */
/* ==================================================================== */

export interface GenerateUserSigOptions {
  /** 租户标识（仅用于审计/多租户路由，签名算法本身不含它） */
  tenantId?: string;
  /** IM 账号（identifier） */
  identifier: string;
  expireSeconds?: number;
  /** 缺省取 process.env.IM_SDKAPPID */
  sdkAppId?: number;
  /** 缺省取 process.env.IM_SECRETKEY；只在服务端内存中出现 */
  secretKey?: string;
  now?: number;
}

/**
 * 签发 UserSig 的便捷包装：凭据可显式注入，也可从服务端环境变量取。
 * 第二个参数保留为租户标识（与旧调用点 `sign(opts, tenantId)` 兼容）。
 */
export function generateUserSig(o: GenerateUserSigOptions, tenantId?: string): IssuedUserSig {
  const sdkAppId = o.sdkAppId ?? Number(process.env.IM_SDKAPPID ?? 0);
  const secretKey = o.secretKey ?? process.env.IM_SECRETKEY ?? '';
  const opts: IssueOptions = {
    identifier: o.identifier,
    sdkAppId,
    secretKey,
    ...(o.expireSeconds !== undefined ? { expireSeconds: o.expireSeconds } : {}),
    ...(o.now !== undefined ? { now: o.now } : {}),
  };
  // tenantId 目前不参与签名；保留参数以便多租户灰度时按租户取不同密钥。
  void (tenantId ?? o.tenantId);
  return issueUserSig(opts);
}
