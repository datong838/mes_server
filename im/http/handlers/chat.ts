/**
 * http/handlers/chat.ts —— 聊天联动三端点：
 *   GET  /api/im/groups             群 key → 真实 IM groupID 映射
 *   GET  /api/im/messages           只读拉群消息（前端聊天框轮询用，不落库、不扫描）
 *   POST /api/im/group-message/send 往真实 IM 群发文本（端到端链路发送端）
 *
 * 群配置文件读取已收进 group/config.ts；本文件只做参数校验与响应编排。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, isRecord, readJson, send } from '../core.js';
import type { ImRouteContext } from '../context.js';
import { fetchGroupMessages } from '../../poll/messages.js';
import { sendGroupMessage } from '../../group/provision.js';
import { readGroupMapState, readPilotMemberNames } from '../../group/config.js';

export async function groupsHandler(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: ImRouteContext,
): Promise<void> {
  try {
    const state = readGroupMapState();
    // 成员姓名映射来自 pilot-groups.json（identifier→清洗后 nick），用于页面显示名
    const memberNames = readPilotMemberNames();
    const raw = state.groups ?? {};
    const groups = Object.entries(raw).map(([key, g]) => ({
      key,
      groupId: g.groupId,
      name: g.name,
      visualName: g.visualName ?? g.name,
      members: g.members ?? [],
    }));
    send(res, 200, {
      ok: true,
      data: { tenantId: state.tenantId ?? null, updatedAt: state.updatedAt ?? null, groups, memberNames },
    });
  } catch (error) {
    fail(res, 503, 'GROUP_MAP_UNAVAILABLE', error instanceof Error ? error.message : String(error));
  }
}

export async function messagesHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const creds = ctx.envCreds();
  if (creds === null) {
    fail(res, 500, 'IM_CREDENTIALS_MISSING', '缺少 IM_SDKAPPID / IM_SECRETKEY');
    return;
  }
  const query = new URL(req.url ?? '', 'http://localhost').searchParams;
  const groupId = query.get('groupId') ?? '';
  if (groupId.trim().length === 0) {
    fail(res, 400, 'INVALID_ARGUMENT', 'groupId 必填');
    return;
  }
  const lastSeqRaw = query.get('lastSeq');
  const countRaw = query.get('count');
  const lastSeq = lastSeqRaw !== null && lastSeqRaw.trim() !== '' ? Number(lastSeqRaw) : undefined;
  const count = countRaw !== null && countRaw.trim() !== '' ? Number(countRaw) : undefined;
  if (lastSeq !== undefined && (!Number.isInteger(lastSeq) || lastSeq < 0)) {
    fail(res, 400, 'INVALID_ARGUMENT', 'lastSeq 必须是非负整数');
    return;
  }
  if (count !== undefined && (!Number.isInteger(count) || count <= 0 || count > 100)) {
    fail(res, 400, 'INVALID_ARGUMENT', 'count 必须是 1..100 的整数');
    return;
  }
  try {
    const result = await fetchGroupMessages(creds, groupId.trim(), {
      ...(lastSeq !== undefined ? { lastSeq } : {}),
      ...(count !== undefined ? { count } : {}),
    });
    const messages = result.messages.map((m) => ({
      msgId: m.msgId,
      seq: m.seq,
      senderId: m.senderId,
      msgType: m.msgType,
      text: m.text,
      eventTime: m.eventTime,
    }));
    send(res, 200, {
      ok: true,
      data: { groupId: groupId.trim(), messages, lastSeq: result.lastSeq, hasMore: result.hasMore },
    });
  } catch (error) {
    const err = error as { code?: string; message?: string };
    fail(res, 502, err.code ?? 'FETCH_FAILED', err.message ?? String(error));
  }
}

export async function groupMessageSendHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const creds = ctx.envCreds();
  if (creds === null) {
    fail(res, 500, 'IM_CREDENTIALS_MISSING', '缺少 IM_SDKAPPID / IM_SECRETKEY');
    return;
  }
  const body = await readJson(req);
  if (!body.ok || !isRecord(body.value)) {
    fail(res, 400, 'INVALID_ARGUMENT', body.ok ? 'body must be an object' : body.reason);
    return;
  }
  const groupId = body.value['groupId'];
  const text = body.value['text'];
  const fromAccount = body.value['fromAccount'];
  if (
    typeof groupId !== 'string' ||
    groupId.trim().length === 0 ||
    typeof text !== 'string' ||
    text.trim().length === 0
  ) {
    fail(res, 400, 'INVALID_ARGUMENT', 'groupId 与 text 必须为非空字符串');
    return;
  }
  try {
    const result = await sendGroupMessage(creds, {
      groupId,
      text,
      ...(typeof fromAccount === 'string' && fromAccount.length > 0 ? { fromAccount } : {}),
    });
    send(res, 200, { ok: true, data: result });
  } catch (error) {
    const err = error as { code?: string; message?: string };
    fail(res, err.code === 'INVALID_ARGUMENT' ? 400 : 502, err.code ?? 'SEND_FAILED', err.message ?? String(error));
  }
}
