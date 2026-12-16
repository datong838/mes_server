/**
 * http/handlers/sync.ts —— 多端信息读同步四端点（协议见 multidevice.md / config.json）：
 *   POST /api/im/sync/register  { accountId, deviceId }               设备登记（≤8/账号）
 *   POST /api/im/sync/resume    { accountId, deviceId, conversationId, since }
 *                               增量拉取：消息 + 群成员事件 + 已读位点；窗口过期返回 resyncRequired
 *   POST /api/im/sync/read      { accountId, conversationId, readSeq } 上报已读（max 合并）
 *   POST /api/im/sync/events    { groupId, type, seq, memberAccount, eventId?, timestamp? }
 *                               写入群成员变更事件（eventId 幂等去重）
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, isRecord, readJson, send } from '../core.js';
import type { ImRouteContext } from '../context.js';
import {
  isMultiDeviceError,
  type MultiDeviceErrorCode,
} from '../../multidevice/index.js';

const STATUS_BY_CODE: Record<MultiDeviceErrorCode, number> = {
  IM_INVALID_PARAM: 400,
  IM_DEVICE_CONFLICT: 409,
  IM_DEVICE_LIMIT_EXCEEDED: 409,
  IM_UNAUTHORIZED: 401,
  IM_RESYNC_REQUIRED: 409,
};

async function readObject(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  const body = await readJson(req);
  if (!body.ok) {
    fail(res, 400, 'INVALID_ARGUMENT', body.reason);
    return null;
  }
  if (!isRecord(body.value)) {
    fail(res, 400, 'INVALID_ARGUMENT', 'body must be an object');
    return null;
  }
  return body.value;
}

function handleSyncError(res: ServerResponse, error: unknown): void {
  if (isMultiDeviceError(error)) {
    fail(res, STATUS_BY_CODE[error.code], error.code, error.message);
    return;
  }
  fail(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
}

export async function syncRegisterHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const payload = await readObject(req, res);
  if (payload === null) return;
  try {
    const result = await ctx.syncService.registerDevice({
      accountId: payload['accountId'],
      deviceId: payload['deviceId'],
    });
    send(res, 200, { ok: true, data: result });
  } catch (error) {
    handleSyncError(res, error);
  }
}

export async function syncResumeHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const payload = await readObject(req, res);
  if (payload === null) return;
  try {
    const result = await ctx.syncService.resume({
      accountId: payload['accountId'],
      deviceId: payload['deviceId'],
      conversationId: payload['conversationId'],
      ...(payload['since'] !== undefined ? { since: payload['since'] } : {}),
    });
    send(res, 200, { ok: true, data: result });
  } catch (error) {
    handleSyncError(res, error);
  }
}

export async function syncReadHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const payload = await readObject(req, res);
  if (payload === null) return;
  try {
    const result = await ctx.syncService.markRead({
      accountId: payload['accountId'],
      conversationId: payload['conversationId'],
      readSeq: payload['readSeq'],
    });
    send(res, 200, { ok: true, data: result });
  } catch (error) {
    handleSyncError(res, error);
  }
}

export async function syncEventsHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const payload = await readObject(req, res);
  if (payload === null) return;
  try {
    const result = await ctx.syncService.ingestGroupEvent({
      groupId: payload['groupId'],
      type: payload['type'],
      seq: payload['seq'],
      memberAccount: payload['memberAccount'],
      ...(payload['eventId'] !== undefined ? { eventId: payload['eventId'] } : {}),
      ...(payload['timestamp'] !== undefined ? { timestamp: payload['timestamp'] } : {}),
    });
    send(res, 200, { ok: true, data: result });
  } catch (error) {
    handleSyncError(res, error);
  }
}
