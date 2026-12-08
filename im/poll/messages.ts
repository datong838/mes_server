/**
 * poll/messages.ts —— 拉群历史消息（REST，存档链路第一层）。
 *
 * 与 poll/fetch.ts 的分工：
 *  - fetch.ts     拉的是**群事件**（入群/退群），用于成员同步与唤醒判定；
 *  - messages.ts  拉的是**群消息**，用于永久存档（01 设计 §9.2 ①）。
 *
 * 上游接口：`/v4/group_open_http_svc/group_msg_get_simple`
 *   req  { GroupId, ReqMsgNumber, LastMsgSeq, LastMsgTime }
 *   resp { ActionStatus:'OK', MsgList:[{ From_Account, MsgSeq, MsgRandom, MsgTime, MsgType, MsgBody:[...] }] }
 *
 * 传输层复用 fetch.ts 的注入点（currentTransport），测试 setHttpTransport 一次即可。
 */
import { IM_CONSOLE_HOST, PollError, currentTransport, type HttpCall, type HttpReply, type ImAppCredentials } from './fetch.js';
import { issueUserSig } from '../auth/usersig.js';

export const GROUP_MSG_PATH = '/v4/group_open_http_svc/group_msg_get_simple';

export interface NormalizedMessage {
  groupId: string;
  /** 群内消息序号（存档主键的一部分，配合 tenant 唯一） */
  seq: number;
  /** 全局唯一消息 ID（MsgSeq + MsgRandom 派生，重拉稳定） */
  msgId: string;
  senderId: string;
  /** 归一化类型：text / image / file / custom / unknown */
  msgType: string;
  /** 文本内容（非文本消息为空串，原文保留在 raw） */
  text: string;
  /** 毫秒时间戳 */
  eventTime: number;
  /** 上游原始消息体（存档保留，不向渲染层暴露） */
  raw: Record<string, unknown>;
}

export interface FetchMessagesOptions {
  /** 已消费到的最大 SEQ；只取更大的 */
  lastSeq?: number;
  /** 单次条数，默认 20，最大 100 */
  count?: number;
  timeoutMs?: number;
}

export interface FetchMessagesResult {
  messages: NormalizedMessage[];
  /** 本次最大 SEQ；无新消息时等于入参 lastSeq */
  lastSeq: number;
  /** 是否可能还有更早/更多消息 */
  hasMore: boolean;
}

const DEFAULT_COUNT = 20;
const MAX_COUNT = 100;
const DEFAULT_TIMEOUT_MS = 10000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const MSG_TYPE_MAP: Record<string, string> = {
  TIMTextElem: 'text',
  TIMImageElem: 'image',
  TIMFileElem: 'file',
  TIMFaceElem: 'face',
  TIMCustomElem: 'custom',
  TIMSoundElem: 'sound',
  TIMVideoFileElem: 'video',
};

/** 从 MsgBody 里抽文本；多段时按顺序拼接。 */
function extractText(body: unknown): string {
  if (!Array.isArray(body)) return '';
  const parts: string[] = [];
  for (const elem of body) {
    if (!isRecord(elem)) continue;
    const elemType = elem['MsgType'];
    const content = elem['MsgContent'];
    if (elemType === 'TIMTextElem' && isRecord(content) && typeof content['Text'] === 'string') {
      parts.push(content['Text']);
    }
  }
  return parts.join('');
}

function normalizeMessage(groupId: string, raw: unknown): NormalizedMessage | null {
  if (!isRecord(raw)) return null;

  const seqRaw = raw['MsgSeq'];
  const seq = typeof seqRaw === 'number' ? seqRaw : Number(seqRaw);
  if (!Number.isInteger(seq) || seq < 0) return null;

  const senderRaw = raw['From_Account'];
  if (typeof senderRaw !== 'string' || senderRaw.length === 0) return null;

  const randomRaw = raw['MsgRandom'];
  const msgRandom = typeof randomRaw === 'number' ? randomRaw : Number(randomRaw);

  // 群消息的元素类型在 MsgBody[0].MsgType 里，顶层常常没有 MsgType
  const bodyRaw = raw['MsgBody'];
  const firstElem = Array.isArray(bodyRaw) && isRecord(bodyRaw[0]) ? (bodyRaw[0] as Record<string, unknown>) : undefined;
  const elemType = typeof firstElem?.['MsgType'] === 'string' ? (firstElem['MsgType'] as string) : '';
  const msgTypeRaw = typeof raw['MsgType'] === 'string' ? raw['MsgType'] : elemType;
  const msgType = MSG_TYPE_MAP[msgTypeRaw] ?? (msgTypeRaw === '' ? 'unknown' : msgTypeRaw);

  // 实测字段名是 MsgTimeStamp（不是文档示例里的 MsgTime），两者都兼容
  const timeRaw = raw['MsgTimeStamp'] ?? raw['MsgTime'];
  const timeNum = typeof timeRaw === 'number' ? timeRaw : Number(timeRaw);
  const eventTime = Number.isFinite(timeNum) ? Math.floor(timeNum > 1e12 ? timeNum : timeNum * 1000) : Date.now();

  return {
    groupId,
    seq,
    msgId: Number.isFinite(msgRandom) ? `${seq}_${msgRandom}` : `${seq}`,
    senderId: senderRaw,
    msgType,
    text: extractText(raw['MsgBody']),
    eventTime,
    raw,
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
  return `https://${IM_CONSOLE_HOST}${GROUP_MSG_PATH}?${params.toString()}`;
}

export async function fetchGroupMessages(
  creds: ImAppCredentials,
  groupId: string,
  options: FetchMessagesOptions = {},
): Promise<FetchMessagesResult> {
  /* ---- 入参/凭据校验（错误码与 fetch.ts 保持一致） ---- */
  if (typeof groupId !== 'string' || groupId.trim().length === 0) {
    throw new PollError('INVALID_OPTIONS', 'groupId must be a non-empty string');
  }
  if (creds == null || typeof creds !== 'object') {
    throw new PollError('INVALID_CREDENTIALS', 'credentials must be an object');
  }
  if (!Number.isInteger(creds.sdkAppId) || creds.sdkAppId <= 0) {
    throw new PollError('INVALID_CREDENTIALS', 'sdkAppId must be a positive integer');
  }
  if (typeof creds.secretKey !== 'string' || creds.secretKey.trim().length === 0) {
    throw new PollError('INVALID_CREDENTIALS', 'secretKey must be a non-empty string');
  }
  if (typeof creds.adminIdentifier !== 'string' || creds.adminIdentifier.trim().length === 0) {
    throw new PollError('INVALID_CREDENTIALS', 'adminIdentifier must be a non-empty string');
  }

  const lastSeq = options.lastSeq ?? 0;
  if (!Number.isInteger(lastSeq) || lastSeq < 0) {
    throw new PollError('INVALID_OPTIONS', 'lastSeq must be a non-negative integer');
  }
  const count = options.count ?? DEFAULT_COUNT;
  if (!Number.isInteger(count) || count <= 0 || count > MAX_COUNT) {
    throw new PollError('INVALID_OPTIONS', `count must be an integer in (0, ${MAX_COUNT}]`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new PollError('INVALID_OPTIONS', 'timeoutMs must be a positive integer');
  }

  /* ---- 请求 ---- */
  const userSig = issueUserSig({
    identifier: creds.adminIdentifier,
    sdkAppId: creds.sdkAppId,
    secretKey: creds.secretKey,
    expireSeconds: 3600,
  }).userSig;

  const body = JSON.stringify({
    GroupId: groupId,
    ReqMsgNumber: count,
    LastMsgSeq: lastSeq,
    LastMsgTime: 0,
  });
  const call: HttpCall = {
    url: buildUrl(creds, userSig, Math.floor(Math.random() * 4294967296)),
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
    reply = await currentTransport()(call);
  } catch (error) {
    throw new PollError(
      'NETWORK_ERROR',
      `transport failed: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }

  if (reply.statusCode < 200 || reply.statusCode >= 300) {
    throw new PollError('HTTP_ERROR', `unexpected HTTP status ${reply.statusCode}`, reply.body);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch {
    throw new PollError('PARSE_ERROR', 'response body is not valid JSON', reply.body);
  }
  if (!isRecord(parsed)) {
    throw new PollError('PARSE_ERROR', 'response body must be a JSON object');
  }

  const actionStatus = parsed['ActionStatus'];
  if (typeof actionStatus === 'string' && actionStatus !== 'OK') {
    throw new PollError(
      'UPSTREAM_ERROR',
      `upstream error: ${typeof parsed['ErrorInfo'] === 'string' ? parsed['ErrorInfo'] : actionStatus}`,
      { errorCode: parsed['ErrorCode'], errorInfo: parsed['ErrorInfo'] },
    );
  }

  // 实测：该接口返回 RspMsgList（文档示例写 MsgList），两者都兼容
  const list = parsed['RspMsgList'] ?? parsed['MsgList'];
  const messages: NormalizedMessage[] = [];
  if (Array.isArray(list)) {
    for (const item of list) {
      const normalized = normalizeMessage(groupId, item);
      // 只保留比游标更新的消息，防止上游回放旧数据
      if (normalized !== null && normalized.seq > lastSeq) {
        messages.push(normalized);
      }
    }
  } else if (list !== undefined && list !== null) {
    throw new PollError('PARSE_ERROR', 'RspMsgList must be an array');
  }

  messages.sort((a, b) => a.seq - b.seq);

  let maxSeq = lastSeq;
  for (const message of messages) {
    if (message.seq > maxSeq) maxSeq = message.seq;
  }

  // 该接口只返回"最新 N 条"，LastMsgSeq/LastMsgTime 实测不生效（无回溯能力）。
  // 因此按"每次拉最新一页 + seq 去重"设计：不声明 hasMore，避免上层死循环翻页；
  // 缺口由存档层按已有 SEQ 检测并如实报 unresolved。
  return { messages, lastSeq: maxSeq, hasMore: false };
}
