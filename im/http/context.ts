/**
 * http/context.ts —— IM 路由运行上下文：依赖装配（pg 存档库 / 扫描源 / 定时拉取）。
 * 把「建 store、建 schema、拼 pullOnce」从路由分发里拆出，路由文件只负责分发。
 */
import type { ImAppCredentials } from '../poll/fetch.js';
import { fetchGroupMessages } from '../poll/messages.js';
import { runArchivePull } from '../archive/pump.js';
import { ensureArchiveSchema, PgArchiveStore, type SqlPool } from '../archive/store/sql.js';
import type { MessageSource } from '../filter/scan.js';
import {
  createArchiveSyncSource,
  ensureMultiDeviceSchema,
  InMemoryMultiDeviceStore,
  MultiDeviceSyncService,
  PgMultiDeviceStore,
  type MultiDeviceStore,
  type SyncMessageSource,
} from '../multidevice/index.js';
import { readEnvCreds } from './credentials.js';

export interface ImRoutesOptions {
  /** 存档源（内存桩/测试注入）；不传则用 pg 存档库 */
  archiveSource?: MessageSource;
  /** pg 连接池（server 有 MES_DATABASE_URL 时注入） */
  pool?: SqlPool;
  /** 存档所属租户 */
  tenantId?: string;
  /** 需要存档的群 ID 列表 */
  groupIds?: string[];
  /** 多端同步消息源（测试注入）；不传则由 pg 存档库适配 */
  syncSource?: SyncMessageSource;
  /** 测试用时钟 */
  now?: () => Date;
}

export interface ImRouteContext {
  options: ImRoutesOptions;
  clock: () => Date;
  envCreds: () => ImAppCredentials | null;
  store: PgArchiveStore | null;
  messageSource: MessageSource | undefined;
  syncService: MultiDeviceSyncService;
  ensureSchema: () => Promise<void>;
  /** 供定时器/端点直接调用的一次拉取（不经过 HTTP）。未接库时抛错。 */
  pullOnce: (
    groupIds?: string[],
    opts?: { pageSize?: number; maxPagesPerGroup?: number },
  ) => Promise<unknown>;
}

export function createImContext(options: ImRoutesOptions = {}): ImRouteContext {
  const clock = options.now ?? (() => new Date());

  const store: PgArchiveStore | null =
    options.pool !== undefined && typeof options.tenantId === 'string' && options.tenantId.length > 0
      ? new PgArchiveStore(options.pool, String(process.env.IM_SDKAPPID ?? ''))
      : null;

  let schemaReady = false;
  async function ensureSchema(): Promise<void> {
    if (schemaReady || options.pool === undefined || options.tenantId === undefined) return;
    await ensureArchiveSchema(options.pool, options.tenantId);
    await ensureMultiDeviceSchema(options.pool);
    schemaReady = true;
  }

  /** 扫描源优先级：显式注入 > pg 存档库 */
  const messageSource: MessageSource | undefined =
    options.archiveSource ??
    (store !== null && options.tenantId !== undefined
      ? (store.asMessageSource(options.tenantId) as MessageSource)
      : undefined);

  const multiDeviceStore: MultiDeviceStore =
    options.pool !== undefined && typeof options.tenantId === 'string' && options.tenantId.length > 0
      ? new PgMultiDeviceStore(options.pool, options.tenantId)
      : new InMemoryMultiDeviceStore();

  const syncSource: SyncMessageSource | undefined =
    options.syncSource ??
    (store !== null && options.tenantId !== undefined
      ? createArchiveSyncSource(store, options.tenantId)
      : undefined);

  const syncService = new MultiDeviceSyncService({
    store: multiDeviceStore,
    ...(syncSource !== undefined ? { source: syncSource } : {}),
    now: () => clock().getTime(),
  });

  async function pullOnce(
    groupIds?: string[],
    opts?: { pageSize?: number; maxPagesPerGroup?: number },
  ): Promise<unknown> {
    if (store === null || options.tenantId === undefined || options.pool === undefined) {
      throw new Error('ARCHIVE_NOT_WIRED: 未配置存档库（需 MES_DATABASE_URL 与 tenantId）');
    }
    const creds = readEnvCreds();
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
      {
        tenantId: options.tenantId,
        groupIds: groups,
        ...(opts?.pageSize !== undefined ? { pageSize: opts.pageSize } : {}),
        ...(opts?.maxPagesPerGroup !== undefined ? { maxPagesPerGroup: opts.maxPagesPerGroup } : {}),
      },
    );
  }

  return {
    options,
    clock,
    envCreds: readEnvCreds,
    store,
    messageSource,
    syncService,
    ensureSchema,
    pullOnce,
  };
}
