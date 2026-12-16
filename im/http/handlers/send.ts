/**
 * http/handlers/send.ts —— POST /api/im/send：模板渲染 + 一岗一号 + 幂等通知发送。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, readJson, send } from '../core.js';
import type { ImRouteContext } from '../context.js';
import { generateUserSig } from '../../auth/usersig.js';
import { handleSendMessage, type SendDeps, type UserSigService } from '../../send/api.js';
import { loadAccounts } from '../../agents/accounts.js';

let idSeq = 0;

function buildSendDeps(now: () => Date): SendDeps {
  const userSig: UserSigService = {
    sign(uid: string, ttl: number): string {
      return generateUserSig({ identifier: uid, expireSeconds: ttl }).userSig;
    },
    revoke(): void {
      // UserSig 为短 TTL，服务端不落存储；吊销由 TTL 与腾讯云侧控制。
    },
  };
  return {
    accounts: loadAccounts(),
    userSig,
    newId: (): string => {
      idSeq += 1;
      return `msg_${Date.now().toString(36)}_${idSeq.toString(36).padStart(4, '0')}`;
    },
    now,
  };
}

export async function sendHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const body = await readJson(req);
  if (!body.ok) {
    fail(res, 400, 'INVALID_ARGUMENT', body.reason);
    return;
  }
  const result = await handleSendMessage(buildSendDeps(ctx.clock), body.value);
  if (result.ok) {
    send(res, 200, { ok: true, data: result.data });
    return;
  }
  const status =
    result.error.code === 'UNKNOWN_AGENT'
      ? 404
      : result.error.code === 'FROM_FROZEN'
        ? 403
        : result.error.code === 'USERSIG_FAILED'
          ? 500
          : 400;
  fail(res, status, result.error.code, result.error.message);
}
