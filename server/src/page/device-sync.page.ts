/**
 * device-sync.page.ts —— M4-c 第一批（U 端）：设备同步（队列 + 提交）。
 *
 * 前端：`SYNC_QUEUE_ENDPOINT = '/api/tnet/device-sync/queue'` → `{tasks,receipts}`
 *       `SYNC_SUBMIT_ENDPOINT = '/api/tnet/device-sync/submit'` → `{task,duplicated}`
 * 注意队列响应形状与列表页不同（不是 items/total），照前端类型返回，不能套错。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_SYNC_TASK = 'syncTask';
export const KIND_SYNC_RECEIPT = 'syncReceipt';
export const KIND_IDEM_SYNC = 'idempotency:page.deviceSync.submit';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const DEVICE_SYNC_PAGES: PageRouteDef[] = [
  { path: 'device-sync/queue', method: 'GET', kind: 'query' },
  { path: 'device-sync/submit', method: 'POST', kind: 'command' },
];

type SyncTaskStatus = 'pending' | 'sent' | 'acked' | 'failed';

interface SyncTask {
  id: string;
  deviceId: string;
  deviceName: string;
  payload: string;
  status: SyncTaskStatus;
  attempts: number;
  updatedAt: string;
}

interface SyncReceipt {
  taskId: string;
  code: number;
  message: string;
  receivedAt: string;
}

export function createDeviceSyncHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET device-sync/queue', async () => {
    const tasks = await readList<SyncTask>({
      pool, kind: KIND_SYNC_TASK, filters: [], page: 1, pageSize: 200, withPaging: false,
    });
    const receipts = await readList<SyncReceipt>({
      pool, kind: KIND_SYNC_RECEIPT, filters: [], page: 1, pageSize: 200, withPaging: false,
    });
    return { tasks: tasks.items, receipts: receipts.items };
  });

  routes.set('POST device-sync/submit', async (input) => {
    const { body, headers } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const deviceId = str(b.deviceId);
    const deviceName = str(b.deviceName);
    const payload = str(b.payload);
    const idemKey = str(b.idempotencyKey) ?? str(headers?.['idempotency-key']);
    if (!deviceId) throw pageFail('INVALID_ARGUMENT', 'deviceId 不能为空');
    if (!deviceName) throw pageFail('INVALID_ARGUMENT', 'deviceName 不能为空');
    if (!payload) throw pageFail('INVALID_ARGUMENT', 'payload 不能为空');
    if (!idemKey) throw pageFail('INVALID_ARGUMENT', 'idempotencyKey 不能为空（幂等键）');

    const s = storeOf(pool);
    const idem = await s.get<{ response: SyncTask }>(KIND_IDEM_SYNC, idemKey);
    if (idem !== undefined) return { task: idem.doc.response, duplicated: true };

    const now = new Date().toISOString();
    const task: SyncTask = {
      id: `SYNC-${idemKey}`, deviceId, deviceName, payload, status: 'pending',
      attempts: 0, updatedAt: now,
    };
    await s.insert(KIND_SYNC_TASK, task.id, task);
    await s.put(KIND_IDEM_SYNC, idemKey, { response: task });
    return { task, duplicated: false };
  });

  return routes;
}
