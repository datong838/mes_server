/**
 * http/handlers/usersig.ts —— POST /api/im/usersig：服务端签 UserSig（SecretKey 不出服务端）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, isRecord, readJson, send } from '../core.js';
import type { ImRouteContext } from '../context.js';
import { generateUserSig, UserSigError } from '../../auth/usersig.js';

export async function usersigHandler(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: ImRouteContext,
): Promise<void> {
  const body = await readJson(req);
  if (!body.ok) {
    fail(res, 400, 'INVALID_ARGUMENT', body.reason);
    return;
  }
  if (!isRecord(body.value)) {
    fail(res, 400, 'INVALID_ARGUMENT', 'body must be an object');
    return;
  }
  const identifier = body.value.identifier;
  if (typeof identifier !== 'string' || identifier.trim().length === 0) {
    fail(res, 400, 'INVALID_ARGUMENT', 'identifier 必须为非空字符串');
    return;
  }
  const expireRaw = body.value.expireSeconds;
  if (expireRaw !== undefined && (typeof expireRaw !== 'number' || !Number.isInteger(expireRaw))) {
    fail(res, 400, 'INVALID_ARGUMENT', 'expireSeconds 必须是整数');
    return;
  }
  try {
    const issued = generateUserSig({
      identifier: identifier.trim(),
      ...(expireRaw !== undefined ? { expireSeconds: expireRaw } : {}),
    });
    send(res, 200, { ok: true, data: issued });
  } catch (error) {
    if (error instanceof UserSigError) {
      fail(res, error.code === 'INVALID_SECRET' ? 500 : 400, error.code, error.message);
    } else {
      fail(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }
  }
}
