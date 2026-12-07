import { createHmac, randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';
import { issueUserSig } from '../auth/usersig.js';

export const IM_CONSOLE_HOST = 'console.tim.qq.com';
export const GROUP_EVENT_PATH = '/v4/group_open_http_svc/get_group_event';

export interface ImAppCredentials {
  sdkAppId: number;
  secretKey: string;
  adminIdentifier: string;
}

export type GroupEventType = 'member_join' | 'member_leave';

export interface NormalizedGroupEvent {
  groupId: string;
  seq: number;
  type: GroupEventType;
  memberAccount: string;
  /** 事件发生时间（毫秒时间戳），来自上游原始字段。 */
  timestamp: number;
}

export interface FetchEventsOptions {
  /** 从该 SEQ 之后开始拉取（不含）。 */
  fromSeq: number;
  /** 单次拉取上限，默认 100，最大 1000。 */
  limit?: number;
  /** 请求超时毫秒，默认 10000。 */
  timeoutMs?: number;
}

export interface FetchEventsResult {
  events: NormalizedGroupEvent[];
  /** 本次返回的最大 SEQ；无事件时等于 fromSeq。 */
  nextSeq: number;
  /** 上游是否还有更多数据。 */
  hasMore: boolean;
}

export type PollErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'INVALID_OPTIONS'
  /** 传输层失败（DNS/连接/超时/socket） */
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'UPSTREAM_ERROR'
  /** 响应体不是合法 JSON 或结构不符 */
  | 'PARSE_ERROR'
  /** 兼容旧名，等价于 NETWORK_ERROR */
  | 'TRANSPORT_ERROR'
  /** 兼容旧名，等价于 PARSE_ERROR */
  | 'MALFORMED_RESPONSE';

export class PollError extends Error {
  readonly code: PollErrorCode;
  readonly details?: unknown;

  constructor(code: PollErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'PollError';
    this.code = code;
    this.details = details;
  }
}

export function isPollError<T>(value: T | PollError): value is PollError {
  return value instanceof PollError;
}

export interface HttpCall {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface HttpReply {
  statusCode: number;
  body: string;
}

export type HttpTransport = (call: HttpCall) => Promise<HttpReply>;

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const DEFAULT_TIMEOUT_MS = 10000;

function defaultTransport(call: HttpCall): Promise<HttpReply> {
  return new Promise<HttpReply>((resolve, reject) => {
    const target = new URL(call.url);
    const req = httpsRequest(
      {
        hostname: target.hostname,
        port: target.port === '' ? 443 : Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: call.method,
        headers: call.headers,
        timeout: call.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err: Error) => {
          reject(err);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`request timeout after ${call.timeoutMs}ms`));
    });
    req.on('error', (err: Error) => {
      reject(err);
    });
    req.write(call.body);
    req.end();
  });
}

let activeTransport: HttpTransport = defaultTransport;

export function setHttpTransport(next: HttpTransport | null): void {
  activeTransport = next ?? defaultTransport;
}

/**
 * 取当前传输实现，供同域模块（poll/messages.ts）复用同一注入点：
 * 测试里只需 setHttpTransport 一次，事件拉取与消息拉取同时生效。
 */
export function currentTransport(): HttpTransport {
  return activeTransport;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '*')
    .replace(/\//g, '-')
    .replace(/=+$/g, '');
}

function hmacSha256Base64Url(key: string, payload: string): string {
  const digest = createHmac('sha256', key).update(payload, 'utf8').digest();
  return base64UrlEncode(digest);
}

/**
 * 生成**真实可用**的 UserSig（腾讯云 TLSSigAPIv2，v2.0）。
 *
 * 2026-12-07 实测教训：四段式 `appid.identifier.expire.sig` 会被判 70003
 * 「The UserSig in use is illegal」；必须用 auth/usersig.ts 的 TLSSig 实现
 * （HMAC over JSON + `+`→`*` / `/`→`-`）。此处唯一来源，避免两套签名漂移。
 */
function buildRealUserSig(creds: ImAppCredentials, expireSeconds: number): string {
  return issueUserSig({
    identifier: creds.adminIdentifier,
    sdkAppId: creds.sdkAppId,
    secretKey: creds.secretKey,
    expireSeconds,
  }).userSig;
}

/**
 * 轻量签名助手（**非**腾讯原生格式，仅用于测试/排障比对）。
 *
 * 契约（poll/fetch.test.ts）：返回 `appid.identifier.expire.signature` 四段，
 * expire 为绝对过期时刻（秒级）。真实调用请用 buildRealUserSig（内部已切换）。
 */
export function genAdminUserSig(creds: ImAppCredentials, expireSeconds = 3600): string {
  if (creds == null || typeof creds !== 'object') {
    throw new PollError('INVALID_CREDENTIALS', 'credentials must be an object');
  }
  if (!Number.isInteger(creds.sdkAppId) || creds.sdkAppId <= 0) {
    throw new PollError('INVALID_CREDENTIALS', 'sdkAppId must be a positive integer');
  }
  if (typeof creds.secretKey !== 'string' || creds.secretKey.length === 0) {
    throw new PollError('INVALID_CREDENTIALS', 'secretKey must be a non-empty string');
  }
  if (typeof creds.adminIdentifier !== 'string' || creds.adminIdentifier.trim().length === 0) {
    throw new PollError('INVALID_CREDENTIALS', 'adminIdentifier must be a non-empty string');
  }
  if (!Number.isInteger(expireSeconds) || expireSeconds <= 0) {
    throw new PollError('INVALID_OPTIONS', 'expireSeconds must be a positive integer');
  }

  const now = Math.floor(Date.now() / 1000);
  const expireAt = now + expireSeconds;
  const plain = `${creds.sdkAppId}.${creds.adminIdentifier}.${expireAt}`;
  const signature = createHmac('sha256', creds.secretKey).update(plain, 'utf8').digest('base64url');
  return `${creds.sdkAppId}.${creds.adminIdentifier}.${expireAt}.${signature}`;
}

function validateCredentials(creds: ImAppCredentials): void {
  if (creds == null || typeof creds !== 'object') {
    throw new PollError('INVALID_CREDENTIALS', 'credentials must be an object');
  }
  if (!Number.isInteger(creds.sdkAppId) || creds.sdkAppId <= 0) {
    throw new PollError('INVALID_CREDENTIALS', 'sdkAppId must be a positive integer');
  }
  if (typeof creds.secretKey !== 'string' || creds.secretKey.length === 0) {
    throw new PollError('INVALID_CREDENTIALS', 'secretKey must be a non-empty string');
  }
  if (typeof creds.adminIdentifier !== 'string' || creds.adminIdentifier.trim().length === 0) {
    throw new PollError('INVALID_CREDENTIALS', 'adminIdentifier must be a non-empty string');
  }
}

function validateOptions(options: FetchEventsOptions): { fromSeq: number; limit: number; timeoutMs: number } {
  if (options == null || typeof options !== 'object') {
    throw new PollError('INVALID_OPTIONS', 'options must be an object');
  }
  if (!Number.isInteger(options.fromSeq) || options.fromSeq < 0) {
    throw new PollError('INVALID_OPTIONS', 'fromSeq must be a non-negative integer');
  }
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_LIMIT) {
    throw new PollError('INVALID_OPTIONS', `limit must be an integer in (0, ${MAX_LIMIT}]`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new PollError('INVALID_OPTIONS', 'timeoutMs must be a positive integer');
  }
  return { fromSeq: options.fromSeq, limit, timeoutMs };
}

interface RawGroupEvent {
  GroupId?: unknown;
  Seq?: unknown;
  /** 上游新口径：Join / Quit … */
  EventType?: unknown;
  /** 旧口径：member_join / member_leave */
  Type?: unknown;
  MemberAccount?: unknown;
  /** 批量事件（退群等）用 MemberList[] */
  MemberList?: unknown;
  /** 上游新口径：秒或毫秒 */
  EventTime?: unknown;
  /** 旧口径：秒级 */
  MsgTime?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** 秒/毫秒自适应：> 1e12 视为毫秒。 */
function toMillis(value: unknown): number | undefined {  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.floor(value > 1e12 ? value : value * 1000);
}

function pickEventType(raw: unknown): GroupEventType | undefined {
  if (raw === 'member_join' || raw === 'Join' || raw === 'join') return 'member_join';
  if (raw === 'member_leave' || raw === 'Quit' || raw === 'quit' || raw === 'Kick') return 'member_leave';
  return undefined;
}

function pickMemberAccount(rec: Record<string, unknown>): string | undefined {
  const direct = rec['MemberAccount'];
  if (typeof direct === 'string' && direct.length > 0) return direct;

  const legacy = rec['Member_Account'];
  if (typeof legacy === 'string' && legacy.length > 0) return legacy;

  const list = rec['MemberList'];
  if (Array.isArray(list) && list.length > 0) {
    const first = asRecord(list[0]);
    const account = first?.['Member_Account'] ?? first?.['MemberAccount'];
    if (typeof account === 'string' && account.length > 0) return account;
  }
  return undefined;
}

function normalizeEvent(raw: unknown): NormalizedGroupEvent | null {
  const rec = asRecord(raw);
  if (rec === null) return null;

  const groupId = rec['GroupId'];
  const seq = rec['Seq'];
  if (typeof groupId !== 'string' || groupId.length === 0) return null;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return null;

  const eventType = pickEventType(rec['EventType'] ?? rec['Type']);
  if (eventType === undefined) return null;

  const memberAccount = pickMemberAccount(rec);
  if (memberAccount === undefined) return null;

  // EventTime 也可能以字符串数字出现（上游偶发），一并容错
  const rawTime = rec['EventTime'] ?? rec['MsgTime'];
  const numericTime = typeof rawTime === 'string' && rawTime.trim() !== '' ? Number(rawTime) : rawTime;
  const timestamp = toMillis(numericTime) ?? Date.now();

  return { groupId, seq, type: eventType, memberAccount, timestamp };
}

function buildUrl(creds: ImAppCredentials, userSig: string, random: number): string {
  const params = new URLSearchParams({
    sdkappid: String(creds.sdkAppId),
    identifier: creds.adminIdentifier,
    usersig: userSig,
    random: String(random),
    contenttype: 'json',
  });
  return `https://${IM_CONSOLE_HOST}${GROUP_EVENT_PATH}?${params.toString()}`;
}

export async function fetchGroupEvents(
  creds: ImAppCredentials,
  options: FetchEventsOptions,
): Promise<FetchEventsResult> {
  validateCredentials(creds);
  const { fromSeq, limit, timeoutMs } = validateOptions(options);

  // 真实调用必须用 TLSSig（四段式会被腾讯云判 70003），见 buildRealUserSig 注释。
  const userSig = buildRealUserSig(creds, 3600);
  const random = Math.floor(Math.random() * 4294967296);
  const url = buildUrl(creds, userSig, random);
  const body = JSON.stringify({ Seq: fromSeq, ReqMsgNumber: limit });

  const call: HttpCall = {
    url,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    },
    body,
    timeoutMs,
  };

  let reply: HttpReply;
  try {
    reply = await activeTransport(call);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PollError('NETWORK_ERROR', `transport failed: ${message}`, err);
  }

  if (reply.statusCode < 200 || reply.statusCode >= 300) {
    throw new PollError('HTTP_ERROR', `unexpected HTTP status ${reply.statusCode}`, reply.body);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch (err) {
    throw new PollError('PARSE_ERROR', 'response body is not valid JSON', reply.body);
  }

  const root = asRecord(parsed);
  if (root === null) {
    throw new PollError('PARSE_ERROR', 'response body must be a JSON object');
  }

  const actionStatus = root['ActionStatus'];
  if (typeof actionStatus === 'string' && actionStatus !== 'OK') {
    const errCode = root['ErrorCode'];
    const errInfo = root['ErrorInfo'];
    throw new PollError(
      'UPSTREAM_ERROR',
      `upstream error: ${typeof errInfo === 'string' ? errInfo : actionStatus}`,
      { errorCode: errCode, errorInfo: errInfo },
    );
  }

  const rawEvents = root['GroupEventList'];
  const events: NormalizedGroupEvent[] = [];
  if (Array.isArray(rawEvents)) {
    for (const raw of rawEvents) {
      const normalized = normalizeEvent(raw);
      if (normalized !== null) {
        events.push(normalized);
      }
    }
  } else if (rawEvents !== undefined && rawEvents !== null) {
    throw new PollError('MALFORMED_RESPONSE', 'GroupEventList must be an array');
  }

  events.sort((a, b) => a.seq - b.seq);

  let nextSeq = fromSeq;
  for (const event of events) {
    if (event.seq > nextSeq) {
      nextSeq = event.seq;
    }
  }

  const hasMore = events.length >= limit;

  return { events, nextSeq, hasMore };
}

export function newRequestId(): string {
  return randomUUID();
}
