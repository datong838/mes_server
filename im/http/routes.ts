/**
 * cloud/im/http/routes.ts —— IM 服务端 HTTP 入口（独立前缀 /api/im/*）。
 *
 * 为什么不进 594 契约表：契约表是冻结的、由设计库机械生成，且起服自检按条数断言；
 * 硬塞新 api 会让「契约 594 / 可路由 123」这些数字失真。参照 auth 的做法，
 * 用独立前缀挂 beforeRoute（见 cloud/server/src/index.ts），响应仍走统一判别式结构。
 *
 * 端点：
 *   GET  /api/im/health          —— 配置自检（只报有没有，不回密钥）
 *   POST /api/im/usersig         —— 签发 UserSig（服务端持有 SecretKey）
 *   POST /api/im/send            —— 发送消息（模板渲染 + 一岗一号 + 幂等）
 *   POST /api/im/scan            —— 存档事后扫描（需要存档源接线，未接时 501）
 *   GET  /api/im/archive/status  —— 存档链路状态（未接时 wired=false）
 *   GET  /api/im/groups          —— 视觉稿群 key → 真实 IM groupID 映射（前端联动用）
 *   GET  /api/im/messages        —— 只读拉群消息（前端聊天框轮询用，不落库、不扫描）
 *   POST /api/im/group-message/send —— 往真实 IM 群发文本（端到端链路发送端）
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateUserSig, UserSigError } from '../auth/usersig.js';
import { handleSendMessage, type SendDeps, type UserSigService } from '../send/api.js';
import { runScan, ScanError, type MessageSource } from '../filter/scan.js';
import { fetchGroupMessages } from '../poll/messages.js';
import { runArchivePull } from '../archive/pump.js';
import { ensureArchiveSchema, PgArchiveStore, type SqlPool } from '../archive/store/sql.js';
import type { ImAppCredentials } from '../poll/fetch.js';

export const IM_PREFIX = '/api/im/';

const MAX_BODY_BYTES = 256 * 1024;

export interface ImRoutesOptions {
  /** 存档源（内存桩/测试注入）；不传则用 pg 存档库 */
  archiveSource?: MessageSource;
  /** pg 连接池（server 有 MES_DATABASE_URL 时注入） */
  pool?: SqlPool;
  /** 存档所属租户 */
  tenantId?: string;
  /** 需要存档的群 ID 列表 */
  groupIds?: string[];
  /** 测试用时钟 */
  now?: () => Date;
}

interface HandlerResponse {
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { ok: false, code, message });
}

function readJson(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        req.resume();
        resolve({ ok: false, reason: 'body too large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim().length === 0) {
        resolve({ ok: true, value: {} });
        return;
      }
      try {
        resolve({ ok: true, value: JSON.parse(text) as unknown });
      } catch {
        resolve({ ok: false, reason: 'body is not valid JSON' });
      }
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, reason: 'request stream error' });
      }
    });
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/* ------------------------------ 账号清单 ------------------------------ */

interface AccountRow {
  agentId: string;
  frozen: boolean;
}

let cachedAccounts: AccountRow[] | undefined;

function loadAccounts(): AccountRow[] {
  if (cachedAccounts !== undefined) return cachedAccounts;
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'accounts.json');
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { accounts?: unknown };
    const list = Array.isArray(raw.accounts) ? raw.accounts : [];
    cachedAccounts = list
      .filter(isRecord)
      .filter((a) => typeof a.identifier === 'string' && a.identifier.length > 0)
      .map((a) => ({ agentId: a.identifier as string, frozen: a.status !== 'enabled' }));
  } catch {
    cachedAccounts = [];
  }
  return cachedAccounts;
}

/* ------------------------------ 依赖装配 ------------------------------ */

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

/* -------------------------------- 路由 -------------------------------- */

export interface ImRoutes {
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean>;
  /** 供定时器直接调用的一次拉取（不经过 HTTP）。未接库时抛错。 */
  pullOnce(groupIds?: string[], opts?: { pageSize?: number; maxPagesPerGroup?: number }): Promise<unknown>;
}

export function createImRoutes(options: ImRoutesOptions = {}): ImRoutes {
  const clock = options.now ?? (() => new Date());

  const envCreds = (): ImAppCredentials | null => {
    const sdkAppId = Number(process.env.IM_SDKAPPID ?? 0);
    const secretKey = process.env.IM_SECRETKEY ?? '';
    const adminIdentifier = process.env.IM_ADMIN_IDENTIFIER ?? 'administrator';
    if (!Number.isInteger(sdkAppId) || sdkAppId <= 0 || secretKey.length === 0) return null;
    return { sdkAppId, secretKey, adminIdentifier };
  };

  const store: PgArchiveStore | null =
    options.pool !== undefined && typeof options.tenantId === 'string' && options.tenantId.length > 0
      ? new PgArchiveStore(options.pool, String(process.env.IM_SDKAPPID ?? ''))
      : null;

  let schemaReady = false;
  async function ensureSchema(): Promise<void> {
    if (schemaReady || options.pool === undefined || options.tenantId === undefined) return;
    await ensureArchiveSchema(options.pool, options.tenantId);
    schemaReady = true;
  }

  /** 扫描源优先级：显式注入 > pg 存档库 */
  const messageSource: MessageSource | undefined =
    options.archiveSource ??
    (store !== null && options.tenantId !== undefined ? (store.asMessageSource(options.tenantId) as MessageSource) : undefined);

  async function pullOnce(
    groupIds?: string[],
    opts?: { pageSize?: number; maxPagesPerGroup?: number },
  ): Promise<unknown> {
    if (store === null || options.tenantId === undefined || options.pool === undefined) {
      throw new Error('ARCHIVE_NOT_WIRED: 未配置存档库（需 MES_DATABASE_URL 与 tenantId）');
    }
    const creds = envCreds();
    if (creds === null) {
      throw new Error('IM_CREDENTIALS_MISSING: 缺少 IM_SDKAPPID / IM_SECRETKEY');
    }
    const groups = groupIds !== undefined && groupIds.length > 0 ? groupIds : (options.groupIds ?? []);
    if (groups.length === 0) {
      throw new Error('INVALID_ARGUMENT: groupIds 为空（body 或 IM_ARCHIVE_GROUPS）');
    }

    await ensureSchema();
    return runArchivePull(
      {
        pull: {
          fetchRecent: async (groupId, lastSeq, count) => {
            const r = await fetchGroupMessages(creds, groupId, { lastSeq, count });
            return { messages: r.messages, lastSeq: r.lastSeq, hasMore: r.hasMore };
          },
        },
        store,
      },
      { tenantId: options.tenantId, groupIds: groups, ...(opts?.pageSize !== undefined ? { pageSize: opts.pageSize } : {}), ...(opts?.maxPagesPerGroup !== undefined ? { maxPagesPerGroup: opts.maxPagesPerGroup } : {}) },
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith(IM_PREFIX)) return false;
    const route = path.slice(IM_PREFIX.length).replace(/\/+$/, '');
    const method = (req.method ?? 'GET').toUpperCase();

    // GET /api/im/health
    if (route === 'health' && method === 'GET') {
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
          archiveWired: messageSource !== undefined,
        },
      });
      return true;
    }

    // GET /api/im/groups —— 视觉稿群 key → 真实 IM groupID（前端 AI 核对块联动用）
    if (route === 'groups' && method === 'GET') {
      const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'group', 'group-map.json');
      try {
        const state = JSON.parse(readFileSync(file, 'utf8')) as {
          updatedAt?: string;
          tenantId?: string;
          groups?: Record<string, { groupId: string; visualName?: string; name: string; members?: string[] }>;
        };
        // 成员姓名映射来自 pilot-groups.json（identifier→清洗后 nick），用于页面显示名
        const configFile = join(dirname(fileURLToPath(import.meta.url)), '..', 'group', 'pilot-groups.json');
        const memberNames: Record<string, string> = {};
        try {
          const config = JSON.parse(readFileSync(configFile, 'utf8')) as {
            groups?: Array<{ members?: Array<{ identifier: string; nick?: string }> }>;
          };
          for (const g of config.groups ?? []) {
            for (const m of g.members ?? []) {
              if (m.identifier && m.nick) memberNames[m.identifier] = m.nick;
            }
          }
        } catch {
          // 配置读取失败不影响群映射主功能，姓名回退为 identifier
        }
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
      return true;
    }

    // GET /api/im/messages —— 只读拉群消息（前端聊天框轮询用，不落库、不扫描）
    // query: groupId=<真实groupID>&lastSeq=<整数>&count=<1..100>
    // 只返回归一化安全字段，不暴露 raw（与 archive/store.asMessageSource 同口径）。
    if (route === 'messages' && method === 'GET') {
      const creds = envCreds();
      if (creds === null) {
        fail(res, 500, 'IM_CREDENTIALS_MISSING', '缺少 IM_SDKAPPID / IM_SECRETKEY');
        return true;
      }
      const query = new URL(req.url ?? '', 'http://localhost').searchParams;
      const groupId = query.get('groupId') ?? '';
      if (groupId.trim().length === 0) {
        fail(res, 400, 'INVALID_ARGUMENT', 'groupId 必填');
        return true;
      }
      const lastSeqRaw = query.get('lastSeq');
      const countRaw = query.get('count');
      const lastSeq = lastSeqRaw !== null && lastSeqRaw.trim() !== '' ? Number(lastSeqRaw) : undefined;
      const count = countRaw !== null && countRaw.trim() !== '' ? Number(countRaw) : undefined;
      if (lastSeq !== undefined && (!Number.isInteger(lastSeq) || lastSeq < 0)) {
        fail(res, 400, 'INVALID_ARGUMENT', 'lastSeq 必须是非负整数');
        return true;
      }
      if (count !== undefined && (!Number.isInteger(count) || count <= 0 || count > 100)) {
        fail(res, 400, 'INVALID_ARGUMENT', 'count 必须是 1..100 的整数');
        return true;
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
        send(res, 200, { ok: true, data: { groupId: groupId.trim(), messages, lastSeq: result.lastSeq, hasMore: result.hasMore } });
      } catch (error) {
        const err = error as { code?: string; message?: string };
        fail(res, 502, err.code ?? 'FETCH_FAILED', err.message ?? String(error));
      }
      return true;
    }

    // POST /api/im/group-message/send —— 往真实 IM 群发文本（端到端链路发送端）
    if (route === 'group-message/send' && method === 'POST') {
      const creds = envCreds();
      if (creds === null) {
        fail(res, 500, 'IM_CREDENTIALS_MISSING', '缺少 IM_SDKAPPID / IM_SECRETKEY');
        return true;
      }
      const body = await readJson(req);
      if (!body.ok || !isRecord(body.value)) {
        fail(res, 400, 'INVALID_ARGUMENT', body.ok ? 'body must be an object' : body.reason);
        return true;
      }
      const groupId = body.value['groupId'];
      const text = body.value['text'];
      const fromAccount = body.value['fromAccount'];
      if (typeof groupId !== 'string' || groupId.trim().length === 0 || typeof text !== 'string' || text.trim().length === 0) {
        fail(res, 400, 'INVALID_ARGUMENT', 'groupId 与 text 必须为非空字符串');
        return true;
      }
      try {
        const { sendGroupMessage } = await import('../group/provision.js');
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
      return true;
    }

    // POST /api/im/usersig
    if (route === 'usersig' && method === 'POST') {
      const body = await readJson(req);
      if (!body.ok) {
        fail(res, 400, 'INVALID_ARGUMENT', body.reason);
        return true;
      }
      if (!isRecord(body.value)) {
        fail(res, 400, 'INVALID_ARGUMENT', 'body must be an object');
        return true;
      }
      const identifier = body.value.identifier;
      if (typeof identifier !== 'string' || identifier.trim().length === 0) {
        fail(res, 400, 'INVALID_ARGUMENT', 'identifier 必须为非空字符串');
        return true;
      }
      const expireRaw = body.value.expireSeconds;
      if (expireRaw !== undefined && (typeof expireRaw !== 'number' || !Number.isInteger(expireRaw))) {
        fail(res, 400, 'INVALID_ARGUMENT', 'expireSeconds 必须是整数');
        return true;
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
      return true;
    }

    // POST /api/im/send
    if (route === 'send' && method === 'POST') {
      const body = await readJson(req);
      if (!body.ok) {
        fail(res, 400, 'INVALID_ARGUMENT', body.reason);
        return true;
      }
      const result = await handleSendMessage(buildSendDeps(clock), body.value);
      if (result.ok) {
        send(res, 200, { ok: true, data: result.data });
        return true;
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
      return true;
    }

    // POST /api/im/scan
    if (route === 'scan' && method === 'POST') {
      if (messageSource === undefined) {
        fail(res, 501, 'ARCHIVE_NOT_WIRED', '存档源未接线：先落 im_archive_message 或注入 archiveSource');
        return true;
      }
      const body = await readJson(req);
      if (!body.ok) {
        fail(res, 400, 'INVALID_ARGUMENT', body.reason);
        return true;
      }
      const emitted: unknown[] = [];
      try {
        const result = await runScan(
          {
            source: messageSource,
            sink: { emit: async (alert) => void emitted.push(alert) },
            now: clock,
          },
          body.value,
        );
        send(res, 200, { ok: true, data: { ...result, emitted: emitted.length } });
      } catch (error) {
        if (error instanceof ScanError) {
          fail(res, error.code === 'INVALID_QUERY' ? 400 : 500, error.code, error.message);
        } else {
          fail(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
        }
      }
      return true;
    }

    // POST /api/im/archive/pull —— 触发一次拉取（定时任务/SRE 手动补）
    if (route === 'archive/pull' && method === 'POST') {
      if (store === null || options.tenantId === undefined || options.pool === undefined) {
        fail(res, 501, 'ARCHIVE_NOT_WIRED', '未配置存档库（需 MES_DATABASE_URL 与 tenantId）');
        return true;
      }
      const body = await readJson(req);
      if (!body.ok) {
        fail(res, 400, 'INVALID_ARGUMENT', body.reason);
        return true;
      }
      const payload = isRecord(body.value) ? body.value : {};
      const groupIds = Array.isArray(payload['groupIds'])
        ? payload['groupIds'].filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
        : (options.groupIds ?? []);
      if (groupIds.length === 0) {
        fail(res, 400, 'INVALID_ARGUMENT', 'groupIds 为空：请在 body 传入或在启动配置 IM_ARCHIVE_GROUPS');
        return true;
      }
      const pageSize = typeof payload['pageSize'] === 'number' ? payload['pageSize'] : undefined;
      const maxPages = typeof payload['maxPagesPerGroup'] === 'number' ? payload['maxPagesPerGroup'] : undefined;

      try {
        const summary = await pullOnce(groupIds, {
          ...(pageSize !== undefined ? { pageSize } : {}),
          ...(maxPages !== undefined ? { maxPagesPerGroup: maxPages } : {}),
        });
        send(res, 200, { ok: true, data: summary });
      } catch (error) {
        const err = error as { code?: string; message?: string };
        if (err.code !== undefined) {
          fail(res, 502, err.code, err.message ?? err.code);
        } else {
          fail(res, 500, 'INTERNAL_ERROR', err.message ?? String(error));
        }
      }
      return true;
    }

    // GET /api/im/archive/status
    if (route === 'archive/status' && method === 'GET') {
      if (store === null || options.tenantId === undefined) {
        send(res, 200, { ok: true, data: { wired: false, reason: 'ARCHIVE_NOT_WIRED' } });
        return true;
      }
      try {
        await ensureSchema();
        const groups = options.groupIds ?? (await store.listGroups(options.tenantId));
        const items = [];
        for (const groupId of groups) {
          const stats = await store.stats(options.tenantId, groupId);
          items.push({ groupId, ...stats });
        }
        const total = await store.stats(options.tenantId);
        send(res, 200, {
          ok: true,
          data: { wired: true, tenantId: options.tenantId, groups: items, total },
        });
      } catch (error) {
        fail(res, 500, 'ARCHIVE_UNAVAILABLE', error instanceof Error ? error.message : String(error));
      }
      return true;
    }

    fail(res, 404, 'NOT_FOUND', `未知的 IM 端点: ${method} ${path}`);
    return true;
  }

  return { handle, pullOnce };
}
