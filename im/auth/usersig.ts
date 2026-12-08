/**
 * usersig.ts —— T-Q1-usersig：UserSig 签发与校验（TLSSigAPIv2，服务端专用）。
 *
 * 为什么必须自己在服务端签：SecretKey 只允许存在于服务端内存（见 cloud/im/env.md）。
 * 桌面端只拿到 SDKAppID 与服务端签好的 UserSig；SecretKey 一步都不出服务端。
 *
 * 算法（**以官方 npm 包 tls-sig-api-v2 为准，2026-12-08 逐行对拍**）：
 *   1. 待签串（注意是 `:` 分隔 + 换行，不含 TLS.ver）：
 *        TLS.identifier:<id>\n
 *        TLS.sdkappid:<num>\n
 *        TLS.time:<now>\n
 *        TLS.expire:<expire>\n
 *   2. sig = base64(HMAC-SHA256(secretKey, 待签串))
 *   3. doc = { "TLS.ver":"2.0", "TLS.identifier", "TLS.sdkappid", "TLS.time", "TLS.expire", "TLS.sig" }
 *   4. userSig = escape(base64( **zlib.deflate(JSON.stringify(doc))** ))
 *         escape: `+`→`*`、`/`→`-`、`=`→`_`
 *
 * 踩过的坑（全部实测 70003）：
 *   - HMAC over JSON（少一层行式串）
 *   - 不做 zlib 压缩（服务端 inflate 失败 → 判"非法/解析失败"）
 *   - 把 `=` 直接删掉而不是换成 `_`
 *
 * 本文件只做纯函数 + 明确的错误类型，方便单测；不读 .env（由 registry 注入凭据）。
 */
import { createHmac } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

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

/** 腾讯约定的转义：`+`→`*`、`/`→`-`、`=`→`_`（注意是下划线，不是删除）。 */
function tencentEscape(input: string): string {
  return input.replace(/\+/g, '*').replace(/\//g, '-').replace(/=/g, '_');
}

/** 反解腾讯约定转义。 */
function tencentUnescape(value: string): string {
  return value.replace(/\*/g, '+').replace(/-/g, '/').replace(/_/g, '=');
}

/** 待签名串（与官方 _hmacsha256 完全一致：`:` 分隔、每行结尾换行、不含 TLS.ver）。 */
function contentToBeSigned(identifier: string, sdkAppId: number, time: number, expire: number): string {
  let s = `TLS.identifier:${identifier}\n`;
  s += `TLS.sdkappid:${sdkAppId}\n`;
  s += `TLS.time:${time}\n`;
  s += `TLS.expire:${expire}\n`;
  return s;
}

function hmacBase64(secretKey: string, raw: string): string {
  return createHmac('sha256', secretKey).update(raw, 'utf8').digest('base64');
}

/** 组装 sigDoc（键顺序与官方一致：ver → identifier → sdkappid → time → expire → sig）。 */
function buildDoc(
  identifier: string,
  sdkAppId: number,
  time: number,
  expire: number,
  sig: string,
): Record<string, string | number> {
  return {
    'TLS.ver': '2.0',
    'TLS.identifier': identifier,
    'TLS.sdkappid': sdkAppId,
    'TLS.time': time,
    'TLS.expire': expire,
    'TLS.sig': sig,
  };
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
  if (typeof o.secretKey !== 'string' || o.secretKey.length < 8) {
    // 占位符在下面单独拦（`replace_with_secretkey_from_console` 长度够，故另判前缀）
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
  const sig = hmacBase64(o.secretKey, contentToBeSigned(o.identifier, o.sdkAppId, now, expire));
  const doc = buildDoc(o.identifier, o.sdkAppId, now, expire, sig);
  const userSig = tencentEscape(deflateSync(Buffer.from(JSON.stringify(doc), 'utf8')).toString('base64'));

  return {
    userSig,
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

  let parsed: unknown;
  try {
    const compressed = Buffer.from(tencentUnescape(userSig), 'base64');
    parsed = JSON.parse(inflateSync(compressed).toString('utf8'));
  } catch {
    throw new UserSigError('INVALID_USERSIG', 'userSig 解压/解析失败');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UserSigError('INVALID_USERSIG', 'userSig 结构不是对象');
  }
  const doc = parsed as Record<string, unknown>;

  if (doc['TLS.ver'] !== '2.0') throw new UserSigError('INVALID_USERSIG', '版本不是 2.0');
  if (doc['TLS.identifier'] !== o.identifier) throw new UserSigError('INVALID_USERSIG', 'identifier 不匹配');
  if (doc['TLS.sdkappid'] !== o.sdkAppId) throw new UserSigError('INVALID_USERSIG', 'sdkappid 不匹配');

  const time = Number(doc['TLS.time']);
  const expire = Number(doc['TLS.expire']);
  const sig = doc['TLS.sig'];
  if (typeof sig !== 'string' || sig.length === 0 || !Number.isFinite(time) || !Number.isFinite(expire)) {
    throw new UserSigError('INVALID_USERSIG', '缺少 TLS.time / TLS.expire / TLS.sig');
  }

  // 按官方行式串重建待签内容，再算 HMAC 比对
  const expect = hmacBase64(o.secretKey, contentToBeSigned(o.identifier, o.sdkAppId, time, expire));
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
