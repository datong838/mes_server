/**
 * http/handlers/archive.ts —— 存档相关三端点：
 *   POST /api/im/scan           存档事后扫描（需要存档源接线，未接时 501）
 *   POST /api/im/archive/pull   触发一次拉取（定时任务/SRE 手动补）
 *   GET  /api/im/archive/status 存档链路状态（未接时 wired=false）
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, isRecord, readJson, send } from '../core.js';
import type { ImRouteContext } from '../context.js';
import { runScan, ScanError } from '../../filter/scan.js';

export async function scanHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  if (ctx.messageSource === undefined) {
    fail(res, 501, 'ARCHIVE_NOT_WIRED', '存档源未接线：先落 im_archive_message 或注入 archiveSource');
    return;
  }
  const body = await readJson(req);
  if (!body.ok) {
    fail(res, 400, 'INVALID_ARGUMENT', body.reason);
    return;
  }
  const emitted: unknown[] = [];
  try {
    const result = await runScan(
      {
        source: ctx.messageSource,
        sink: { emit: async (alert) => void emitted.push(alert) },
        now: ctx.clock,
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
}

export async function archivePullHandler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  if (ctx.store === null || ctx.options.tenantId === undefined || ctx.options.pool === undefined) {
    fail(res, 501, 'ARCHIVE_NOT_WIRED', '未配置存档库（需 MES_DATABASE_URL 与 tenantId）');
    return;
  }
  const body = await readJson(req);
  if (!body.ok) {
    fail(res, 400, 'INVALID_ARGUMENT', body.reason);
    return;
  }
  const payload = isRecord(body.value) ? body.value : {};
  const groupIds = Array.isArray(payload['groupIds'])
    ? payload['groupIds'].filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
    : (ctx.options.groupIds ?? []);
  if (groupIds.length === 0) {
    fail(res, 400, 'INVALID_ARGUMENT', 'groupIds 为空：请在 body 传入或在启动配置 IM_ARCHIVE_GROUPS');
    return;
  }
  const pageSize = typeof payload['pageSize'] === 'number' ? payload['pageSize'] : undefined;
  const maxPages = typeof payload['maxPagesPerGroup'] === 'number' ? payload['maxPagesPerGroup'] : undefined;

  try {
    const summary = await ctx.pullOnce(groupIds, {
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
}

export async function archiveStatusHandler(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
): Promise<void> {
  if (ctx.store === null || ctx.options.tenantId === undefined) {
    send(res, 200, { ok: true, data: { wired: false, reason: 'ARCHIVE_NOT_WIRED' } });
    return;
  }
  try {
    await ctx.ensureSchema();
    const groups = ctx.options.groupIds ?? (await ctx.store.listGroups(ctx.options.tenantId));
    const items = [];
    for (const groupId of groups) {
      const stats = await ctx.store.stats(ctx.options.tenantId, groupId);
      items.push({ groupId, ...stats });
    }
    const total = await ctx.store.stats(ctx.options.tenantId);
    send(res, 200, {
      ok: true,
      data: { wired: true, tenantId: ctx.options.tenantId, groups: items, total },
    });
  } catch (error) {
    fail(res, 500, 'ARCHIVE_UNAVAILABLE', error instanceof Error ? error.message : String(error));
  }
}
