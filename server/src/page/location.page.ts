/**
 * location.page.ts —— 库位主数据（Frontend `LocationService` 的真实现）
 *
 * 前端声明（`pages/d/locationMaster/locationMaster.tsx`）：
 *   fetchPage(query: PageQuery): Promise<PageResult<LocationMaster>>
 *   createLocation(input): Promise<LocationMaster>
 *   updateLocation(input): Promise<LocationMaster>
 *   deleteLocation(id): Promise<void>
 *   LocationMaster { id, code, name, warehouseCode, zoneCode, status, capacity, updatedAt }
 *
 * 老库对应数据：
 *   `pubStorePosition` **43 行**（库位：positionName / storeName / startCol / startRow / endCol / endRow）
 *   `pubStoreCata` **2 行**（仓库：storeName / storeIndex）
 *
 * 映射：
 *   code          ← positionName（老库库位名本身当编码，如「A1」）
 *   name          ← positionName
 *   warehouseCode ← storeName（仓库名，老库没有编码，用名字）
 *   zoneCode      ← 'DEFAULT'（老库位只有行列坐标，没有"区域"概念）
 *   capacity      ← 0（老表没有容量字段）
 *   status        ← 'ACTIVE'
 *
 * 老表的 startCol/startRow/endCol/endRow 是**货架坐标**，放进 `coordinates` 额外字段（前端忽略即可）。
 * 新建/修改/删除**不落老表**（历史快照只读），写新实体 `location`，读取时老数据 + 新数据合并，
 * 被新数据覆盖的按新数据返回，被删除的从列表里消失（软删，记 `deleted=true`）。
 *
 * 路由：
 *   GET    /api/tnet/locations            分页列表（?page&pageSize&keyword&status）
 *   POST   /api/tnet/locations            新建
 *   PUT    /api/tnet/locations/{}         修改
 *   DELETE /api/tnet/locations/{}         删除（软删）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface LocationRouteDef {
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  kind: 'command' | 'query';
}

export const LOCATION_PAGES: LocationRouteDef[] = [
  { path: 'locations', method: 'GET', kind: 'query' },
  { path: 'locations', method: 'POST', kind: 'command' },
  { path: 'locations/{}', method: 'PUT', kind: 'command' },
  { path: 'locations/{}', method: 'DELETE', kind: 'command' },
];

export const KIND_LOCATION = 'location';

export type LocationStatus = 'ACTIVE' | 'INACTIVE';

export interface LocationMaster {
  id: string;
  code: string;
  name: string;
  warehouseCode: string;
  zoneCode: string;
  status: LocationStatus;
  capacity: number;
  updatedAt: string;
  /** 老库货架坐标（startCol/startRow/endCol/endRow），前端可忽略 */
  coordinates?: { startCol: number; startRow: number; endCol: number; endRow: number } | null;
}

interface LocationDoc {
  code: string;
  name: string;
  warehouseCode: string;
  zoneCode: string;
  status: LocationStatus;
  capacity: number;
  deleted: boolean;
  version: string;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}
function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
}
function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown };
  return (i?.body ?? {}) as Record<string, unknown>;
}
function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}
function num(v: unknown, def = 0): number {
  if (v === null || v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw pageFail('INVALID_NUMBER', `不是合法数字：${String(v)}`, 400);
  return n;
}

export function createLocationHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  /** 老库 43 行 + 新实体合并后的全量（数量小，一次取完再分页） */
  const loadAll = async (): Promise<LocationMaster[]> => {
    const legacy = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.pubStorePosition'
        order by doc->>'storeName', doc->>'positionName'`,
      [currentTenantId()]);
    const map = new Map<string, LocationMaster>();
    for (const r of legacy.rows) {
      const d = r.doc as Record<string, unknown>;
      const code = String(d.positionName ?? '').trim();
      if (!code) continue;
      const col = Number(d.startCol ?? 0);
      const row = Number(d.startRow ?? 0);
      map.set(code, {
        id: code,
        code,
        name: code,
        warehouseCode: String(d.storeName ?? ''),
        zoneCode: 'DEFAULT',
        status: 'ACTIVE',
        capacity: 0,
        updatedAt: '',
        coordinates: (col || row)
          ? { startCol: col, startRow: row, endCol: Number(d.endCol ?? 0), endRow: Number(d.endRow ?? 0) }
          : null,
      });
    }
    // 新实体覆盖 / 追加
    const created = await storeOf().list<LocationDoc>(KIND_LOCATION, { limit: 2000 });
    for (const r of created) {
      const d = r.doc;
      if (d.deleted) { map.delete(d.code); continue; }
      map.set(d.code, {
        id: d.code, code: d.code, name: d.name, warehouseCode: d.warehouseCode,
        zoneCode: d.zoneCode, status: d.status, capacity: d.capacity,
        updatedAt: r.updatedAt.toISOString(),
        coordinates: map.get(d.code)?.coordinates ?? null,
      });
    }
    return [...map.values()];
  };

  routes.set('GET locations', async (input) => {
    const q = queryOf(input);
    const page = Math.max(1, Number(q.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 20)));
    const keyword = str(q.keyword)?.toLowerCase();
    const status = str(q.status);
    let all = await loadAll();
    if (keyword) {
      all = all.filter((x) => x.code.toLowerCase().includes(keyword)
        || x.name.toLowerCase().includes(keyword)
        || x.warehouseCode.toLowerCase().includes(keyword));
    }
    if (status) all = all.filter((x) => x.status === status);
    const total = all.length;
    const items = all.slice((page - 1) * pageSize, page * pageSize);
    return { items, total, page, pageSize };
  });

  routes.set('POST locations', async (input) => {
    const b = bodyOf(input);
    const code = need(str(b.code), 'code');
    const name = need(str(b.name), 'name');
    const warehouseCode = need(str(b.warehouseCode), 'warehouseCode');
    const zoneCode = str(b.zoneCode) ?? 'DEFAULT';
    const capacity = num(b.capacity);
    const status = (str(b.status) ?? 'ACTIVE') as LocationStatus;
    if (!['ACTIVE', 'INACTIVE'].includes(status)) {
      throw pageFail('INVALID_STATUS', 'status 只能是 ACTIVE / INACTIVE', 400);
    }
    if (capacity < 0) throw pageFail('INVALID_CAPACITY', 'capacity 不能为负', 400);

    // 查重：老库 + 新实体
    const all = await loadAll();
    if (all.some((x) => x.code === code)) {
      throw pageFail('ALREADY_EXISTS', `库位 ${code} 已存在`, 409);
    }
    const store = storeOf();
    const v = await store.insert<LocationDoc>(KIND_LOCATION, code, {
      code, name, warehouseCode, zoneCode, status, capacity, deleted: false, version: '1',
    });
    return {
      item: { id: code, code, name, warehouseCode, zoneCode, status, capacity, updatedAt: new Date().toISOString(), coordinates: null },
      version: v,
    };
  });

  routes.set('PUT locations/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const b = bodyOf(input);
    const store = storeOf();
    const cur = await store.get<LocationDoc>(KIND_LOCATION, id);
    const all = await loadAll();
    const exists = all.find((x) => x.code === id);
    if (!cur && !exists) throw pageFail('NOT_FOUND', `库位 ${id} 不存在`, 404);

    const patch = {
      ...(str(b.name) !== undefined ? { name: str(b.name)! } : {}),
      ...(b.capacity !== undefined ? { capacity: num(b.capacity) } : {}),
      ...(str(b.status) !== undefined ? { status: str(b.status)! as LocationStatus } : {}),
    };
    if (patch.status && !['ACTIVE', 'INACTIVE'].includes(patch.status)) {
      throw pageFail('INVALID_STATUS', 'status 只能是 ACTIVE / INACTIVE', 400);
    }
    if (patch.capacity !== undefined && patch.capacity < 0) {
      throw pageFail('INVALID_CAPACITY', 'capacity 不能为负', 400);
    }

    if (!cur) {
      // 老库库位第一次被改：落一条新实体（继承老值）
      const base: LocationDoc = {
        code: id, name: exists!.name, warehouseCode: exists!.warehouseCode,
        zoneCode: exists!.zoneCode, status: exists!.status, capacity: exists!.capacity,
        deleted: false, version: '1',
      };
      const v = await store.insert<LocationDoc>(KIND_LOCATION, id, { ...base, ...patch });
      return {
        item: { id, ...base, ...patch, updatedAt: new Date().toISOString(), coordinates: exists!.coordinates },
        version: v,
      };
    }
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<LocationDoc>(KIND_LOCATION, id, cur.doc.version,
      (d) => ({ ...d, ...patch, version: next }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return {
      item: {
        id, code: up.code, name: up.name, warehouseCode: up.warehouseCode,
        zoneCode: up.zoneCode, status: up.status, capacity: up.capacity,
        updatedAt: new Date().toISOString(), coordinates: exists?.coordinates ?? null,
      },
      version: Number(next),
    };
  });

  routes.set('DELETE locations/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const store = storeOf();
    const all = await loadAll();
    if (!all.some((x) => x.code === id)) {
      throw pageFail('NOT_FOUND', `库位 ${id} 不存在`, 404);
    }
    const cur = await store.get<LocationDoc>(KIND_LOCATION, id);
    if (!cur) {
      const base: LocationDoc = {
        code: id, name: id, warehouseCode: all.find((x) => x.code === id)!.warehouseCode,
        zoneCode: 'DEFAULT', status: 'ACTIVE', capacity: 0, deleted: true, version: '1',
      };
      await store.insert<LocationDoc>(KIND_LOCATION, id, base);
      return { deleted: true, code: id, note: '现有数据位为只读快照，删除以软删标记落本系统记录' };
    }
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<LocationDoc>(KIND_LOCATION, id, cur.doc.version,
      (d) => ({ ...d, deleted: true, version: next }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { deleted: true, code: id };
  });

  return routes;
}
