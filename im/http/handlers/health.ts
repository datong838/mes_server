/**
 * http/handlers/health.ts —— GET /api/im/health：配置自检（只报有没有，不回密钥）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { send } from '../core.js';
import type { ImRouteContext } from '../context.js';
import { loadAccounts } from '../../agents/accounts.js';

export async function healthHandler(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  const sdkRaw = process.env.IM_SDKAPPID;
  const sdkAppId = sdkRaw !== undefined && Number.isInteger(Number(sdkRaw)) ? Number(sdkRaw) : null;
  const secret = process.env.IM_SECRETKEY ?? '';
  send(res, 200, {
    ok: true,
    data: {
      sdkAppId,
      secretConfigured: secret.length > 0 && !secret.startsWith('replace_with_'),
      adminIdentifier: process.env.IM_ADMIN_IDENTIFIER ?? 'administrator',
      agents: loadAccounts().length,
      archiveWired: ctx.messageSource !== undefined,
    },
  });
}
