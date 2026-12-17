/**
 * production-source-intake.page.ts —— B06 / N13 生产来源落库与读取链路（page 路由层）
 *
 * 端点：
 *   GET  page/production-source/intake             2b 服务端读取（pln01-production-sources-v1 等价结构）
 *   GET  page/production-source/drafts             草稿列表
 *   POST page/production-source/drafts             2a 新建来源草稿
 *   POST page/production-source/drafts/{}/revise   2a 完整修订（新修订，旧修订保留）
 *   POST page/production-source/drafts/{}/approve  2a 独立批准（批准人 ≠ 编制人）
 *   POST page/production-source/drafts/{}/release  2a 整单发布（同事务写生产单 + 来源底表）
 *
 * 逻辑在 production/sourceIntake.ts；本文件只做参数提取与租户隔离（currentTenantId()）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import {
  approveSourceDraft,
  createSourceDraft,
  getIntakeView,
  listSourceDrafts,
  releaseSourceDraft,
  reviseSourceDraft,
} from '../production/sourceIntake.js';

export interface ProductionSourceIntakeRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'query' | 'command';
}

export const PRODUCTION_SOURCE_INTAKE_PAGES: ProductionSourceIntakeRouteDef[] = [
  { path: 'page/production-source/intake', method: 'GET', kind: 'query' },
  { path: 'page/production-source/drafts', method: 'GET', kind: 'query' },
  { path: 'page/production-source/drafts', method: 'POST', kind: 'command' },
  { path: 'page/production-source/drafts/{}/revise', method: 'POST', kind: 'command' },
  { path: 'page/production-source/drafts/{}/approve', method: 'POST', kind: 'command' },
  { path: 'page/production-source/drafts/{}/release', method: 'POST', kind: 'command' },
];

function bodyOf(input: unknown): Record<string, unknown> {
  const { body } = asPageInput(input);
  return body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function draftKeyOf(input: unknown): string {
  const { body, params: p } = input as { body?: unknown; params?: Record<string, string> };
  const params = p ?? {};
  const key = str(params['0']) ?? str(params.id) ?? str((body as Record<string, unknown> | undefined)?.draftId)
    ?? str((body as Record<string, unknown> | undefined)?.draftNo) ?? '';
  return key;
}

export function createProductionSourceIntakeHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/production-source/intake', async (input) => {
    const { query } = asPageInput(input);
    const draftKey = str(query?.draftId) ?? str(query?.draftNo) ?? str(query?.draft);
    return getIntakeView(pool, currentTenantId(), { draftKey });
  });

  routes.set('GET page/production-source/drafts', async () => listSourceDrafts(pool, currentTenantId()));

  routes.set('POST page/production-source/drafts', async (input) =>
    createSourceDraft(pool, currentTenantId(), bodyOf(input)));

  routes.set('POST page/production-source/drafts/{}/revise', async (input) =>
    reviseSourceDraft(pool, currentTenantId(), draftKeyOf(input), bodyOf(input)));

  routes.set('POST page/production-source/drafts/{}/approve', async (input) =>
    approveSourceDraft(pool, currentTenantId(), draftKeyOf(input), bodyOf(input)));

  routes.set('POST page/production-source/drafts/{}/release', async (input) =>
    releaseSourceDraft(pool, currentTenantId(), draftKeyOf(input), bodyOf(input)));

  return routes;
}
