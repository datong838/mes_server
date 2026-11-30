import { createHmac, randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';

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
  | 'TRANSPORT_ERROR'
  | 'HTTP_ERROR'
  | 'UPSTREAM_ERROR'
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
  if (typeof creds.adminIdentifier !== 'string' || creds.adminIdentifier.length === 0) {
    throw new PollError('INVALID_CREDENTIALS', 'adminIdentifier must be a non-empty string');
  }
  if (!Number.isInteger(expireSeconds) || expireSeconds <= 0) {
    throw new PollError('INVALID_CREDENTIALS', 'expireSeconds must be a positive integer');
  }

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    'TLS.ver': '2.0',
    'TLS.identifier': creds.adminIdentifier,
    'TLS.sdkappid': creds.sdkAppId,
    'TLS.expire': expireSeconds,
    'TLS.time': now,
  };
  const raw = JSON.stringify(payload);
  const encoded = base64UrlEncode(raw);
  const signature = hmacSha256Base64Url(creds.secretKey, encoded);
  const sigDoc = {
    'TLS.ver': '2.0',
    'TLS.identifier': creds.adminIdentifier,
    'TLS.sdkappid': creds.sdkAppId,
    'TLS.expire': expireSeconds,
    'TLS.time': now,
    'TLS.sig': signature,
  };
  return base64UrlEncode(JSON.stringify(sigDoc));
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
  if (typeof creds.adminIdentifier !== 'string' || creds.adminIdentifier.length === 0) {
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
  Type?: unknown;
  Member_Account?: unknown;
  MsgTime?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function normalizeEvent(raw: unknown): NormalizedGroupEvent | null {
  const rec = asRecord(raw);
  if (rec === null) {
    return null;
  }
  const groupId = rec['GroupId'];
  const seq = rec['Seq'];
  const type = rec['Type'];
  const memberAccount = rec['Member_Account'];
  const msgTime = rec['MsgTime'];

  if (typeof groupId !== 'string' || groupId.length === 0) {
    return null;
  }
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    return null;
  }
  if (typeof memberAccount !== 'string' || memberAccount.length === 0) {
    return null;
  }
  let eventType: GroupEventType;
  if (type === 'member_join' || type === 'member_leave') {
    eventType = type;
  } else {
    return null;
  }
  let timestamp: number;
  if (typeof msgTime === 'number' && Number.isFinite(msgTime)) {
    timestamp = msgTime > 1e12 ? Math.floor(msgTime) : Math.floor(msgTime * 1000);
  } else {
    timestamp = Date.now();
  }
  return {
    groupId,
    seq,
    type: eventType,
    memberAccount,
    timestamp,
  };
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

  const userSig = genAdminUserSig(creds);
  const random = Math.floor(Math.random() * 4294967296);
  const url = buildUrl(creds, userSig, random);
  const body = JSON.stringify({ From_Account: creds.adminIdentifier, StartSeq: fromSeq, Limit: limit });

  const call: HttpCall = {
    url,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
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
    throw new PollError('TRANSPORT_ERROR', `transport failed: ${message}`, err);
  }

  if (reply.statusCode < 200 || reply.statusCode >= 300) {
    throw new PollError('HTTP_ERROR', `unexpected HTTP status ${reply.statusCode}`, reply.body);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch (err) {
    throw new PollError('MALFORMED_RESPONSE', 'response body is not valid JSON', reply.body);
  }

  const root = asRecord(parsed);
  if (root === null) {
    throw new PollError('MALFORMED_RESPONSE', 'response body must be a JSON object');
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
