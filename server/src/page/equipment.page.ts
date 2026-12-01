/**
 * equipment.page.ts —— 设备域（报修 / 保养计划 / 保养接单 / 调试任务 / 巡检审核）
 *
 * 覆盖前端已声明的 13 个方法（第 5 步 194 分级里「可做（设备 100 行）」那一组）：
 *   RepairDraftApi.list / save
 *   MaintenancePlanApi.list / create
 *   MaintenanceJourneyApi.listAssignments / acceptAssignment
 *   EquipmentTaskRouteApi.list / accept / recordCommissioning
 *   ReviewEquipmentWalkthroughApi.list / review
 *   ReviewEquipmentWalkthroughService.load / review
 *
 * 数据来源与真实性（实测，非推测）：
 *   · `pubsbxx` = 100 台设备台账（sbbh/sbdm/sbmc/sbgg/gydm/syzt/careDays/initCareDate/mainParas/sbPosition/managerCode）
 *     —— 保养周期与首次保养日**老系统真有值**，所以"下次保养日"是算出来的，不是编的。
 *   · `sbRepairCata` = 0 行（维修类目从未维护），且老库**没有任何维修工单表**。
 *     所以维修单只能是新实体（kind=equipmentRepair），并在 doc 里写 `_legacyRef` 指回设备。
 *   · 巡检/调试/审核同理：老库无表 → 新 kind，但设备号必须校验存在于 pubsbxx（防挂空设备）。
 *
 * 一条口径（与第 2 步一致）：老库 `syzt` 是设备使用状态文本，不做枚举猜测；
 * 原样透出为 `useStatus`，仅在能判定时给出 `running` 布尔。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface EquipRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const EQUIPMENT_PAGES: EquipRouteDef[] = [
  { path: 'equipment/devices', method: 'GET', kind: 'query' },
  { path: 'equipment/repairs', method: 'GET', kind: 'query' },
  { path: 'equipment/repairs/draft', method: 'POST', kind: 'command' },
  { path: 'equipment/maintenance-plans', method: 'GET', kind: 'query' },
  { path: 'equipment/maintenance-plans', method: 'POST', kind: 'command' },
  { path: 'equipment/maintenance-journeys', method: 'GET', kind: 'query' },
  { path: 'equipment/maintenance-assignments/{}/accept', method: 'POST', kind: 'command' },
  { path: 'equipment/task-routes', method: 'GET', kind: 'query' },
  { path: 'equipment/task-routes/{}/accept', method: 'POST', kind: 'command' },
  { path: 'equipment/task-routes/{}/commissioning', method: 'POST', kind: 'command' },
  { path: 'equipment/walkthroughs', method: 'GET', kind: 'query' },
  { path: 'equipment/walkthroughs/{}', method: 'GET', kind: 'query' },
  { path: 'equipment/walkthroughs/{}/review', method: 'POST', kind: 'command' },
];

export const KIND_EQUIP_REPAIR = 'equipmentRepair';
export const KIND_EQUIP_MAINT_PLAN = 'equipmentMaintenancePlan';
export const KIND_EQUIP_MAINT_TASK = 'equipmentMaintenanceTask';
export const KIND_EQUIP_TASK = 'equipmentTask';
export const KIND_EQUIP_WALKTHROUGH = 'equipmentWalkthrough';

/** 设备台账可过滤字段白名单（不在白名单 = 400，不静默空集）。 */
const DEVICE_FILTERS = ['sbbh', 'sbdm', 'gydm', 'syzt', 'managerCode', 'sbPosition', 'bmdm', 'khdm'] as const;

interface DeviceRow {
  _key: string;
  sbbh?: string;
  sbdm?: string;
  sbmc?: string;
  sbgg?: string;
  gydm?: string;
  syzt?: string;
  careDays?: string | number;
  initCareDate?: string;
  mainParas?: string;
  sbPosition?: string;
  managerCode?: string;
  gmsj?: string;
  endDate?: string;
  wxrx?: string;
}

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  if (!Number.isFinite(x)) throw pageFail('INVALID_NUMBER', `不是合法数字：${String(v)}`, 400);
  return x;
}

/** 按 `careDays`（保养间隔天数）+ `initCareDate`（首次保养日）算下次保养日与到期状态。 */
export function nextCareDate(initCareDate: string | undefined, careDays: number, now = new Date()):
  { nextDue: string | null; overdueDays: number; status: 'overdue' | 'due_soon' | 'ok' | 'unknown' } {
  if (!initCareDate || !Number.isFinite(careDays) || careDays <= 0) {
    return { nextDue: null, overdueDays: 0, status: 'unknown' };
  }
  const start = new Date(initCareDate);
  if (Number.isNaN(start.getTime())) return { nextDue: null, overdueDays: 0, status: 'unknown' };
  // 按固定间隔推进到"第一个不早于今天"的日期（老系统 careDays 是常量间隔，不是 cron）
  let due = new Date(start.getTime());
  let guard = 0;
  while (due.getTime() < now.getTime() && guard < 10000) {
    due = new Date(due.getTime() + careDays * 86400000);
    guard += 1;
  }
  const overdueDays = Math.floor((now.getTime() - due.getTime()) / 86400000);
  const remainDays = Math.ceil((due.getTime() - now.getTime()) / 86400000);
  const status: 'overdue' | 'due_soon' | 'ok' =
    overdueDays > 0 ? 'overdue' : remainDays <= 7 ? 'due_soon' : 'ok';
  return { nextDue: due.toISOString().slice(0, 10), overdueDays: Math.max(0, overdueDays), status };
}

export function createEquipmentHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  /** 设备号必须真实存在（防止把巡检/报修挂到不存在的设备上）。 */
  const assertDevice = async (sbbh: string): Promise<DeviceRow> => {
    const r = await pool.query<{ doc: DeviceRow }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx' and doc->>'sbbh'=$2 limit 1`,
      [currentTenantId(), sbbh]);
    if (!r.rowCount) throw pageFail('DEVICE_NOT_FOUND', `设备 ${sbbh} 不在设备台账（pubsbxx）中`, 404);
    return r.rows[0].doc;
  };

  // ── 设备台账（各页共用） ─────────────────────────────────────
  routes.set('GET equipment/devices', async (input) => {
    const { query } = asPageInput(input);
    return readLegacyPage<DeviceRow>(pool, {
      table: 'pubsbxx',
      filters: [
        { field: 'sbbh', value: str(query?.sbbh) },
        { field: 'gydm', value: str(query?.gydm) },
        { field: 'syzt', value: str(query?.syzt) },
        { field: 'managerCode', value: str(query?.managerCode) },
        { field: 'bmdm', value: str(query?.bmdm) },
      ],
      allowedFields: DEVICE_FILTERS,
      keyword: { fields: ['sbbh', 'sbdm', 'sbmc'], value: str(query?.keyword) },
      orderBy: { field: 'sbbh' },
      page: num(query?.page, 1),
      pageSize: Math.min(200, num(query?.pageSize, 20)),
    });
  });

  // ── 报修单（RepairDraftApi）──────────────────────────────────
  routes.set('GET equipment/repairs', async (input) => {
    const { query } = asPageInput(input);
    const page = num(query?.page, 1);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_EQUIP_REPAIR];
    for (const [field, val] of [['status', str(query?.status)], ['sbbh', str(query?.sbbh)], ['reporter', str(query?.reporter)]] as const) {
      if (val === undefined) continue;
      args.push(val);
      where.push(`doc->>'${field}' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ doc: unknown }>(
      `select doc from records_data where ${whereSql} order by updated_at desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    return { items: rows.rows.map((r) => r.doc), total: Number(total.rows[0]?.c ?? 0), page, pageSize };
  });

  routes.set('POST equipment/repairs/draft', async (input) => {
    const b = bodyOf(input);
    const sbbh = need(str(b.sbbh), 'sbbh');
    await assertDevice(sbbh);
    const reporter = str(b.reporter) ?? currentTenantId();
    const faultDesc = need(str(b.faultDesc), 'faultDesc');
    // 幂等键：同一设备同一报修人同一天同一描述视为同一条草稿（移动端重复点击）
    const draftKey = str(b.draftId) ?? `${sbbh}:${reporter}:${new Date().toISOString().slice(0, 10)}:${faultDesc.slice(0, 24)}`;
    const store = storeOf();
    const exists = await store.get<Record<string, unknown>>(KIND_EQUIP_REPAIR, draftKey);
    if (exists) return { id: draftKey, ...exists.doc, replayed: true };
    const doc = {
      sbbh,
      reporter,
      faultDesc,
      urgency: str(b.urgency) ?? 'normal',
      occurAt: str(b.occurAt) ?? new Date().toISOString(),
      status: 'draft',
      version: '1',
      _legacyRef: { kind: 'legacy.full.pubsbxx', key: sbbh },
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: reporter }],
    };
    await store.insert(KIND_EQUIP_REPAIR, draftKey, doc);
    return { id: draftKey, ...doc, replayed: false };
  });

  // ── 保养计划：由台账 careDays/initCareDate 实时算，不落库 ─────
  routes.set('GET equipment/maintenance-plans', async (input) => {
    const { query } = asPageInput(input);
    const wantStatus = str(query?.status);
    const page = num(query?.page, 1);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    // 计划是"算"出来的（每台设备一条），所以先全量取台账再过滤分页：
    // 100 台设备，全量在内存里算完再切页，比在 SQL 里复刻日期推进逻辑更可靠。
    const all = await readLegacyPage<DeviceRow>(pool, {
      table: 'pubsbxx',
      keyword: { fields: ['sbbh', 'sbmc'], value: str(query?.keyword) },
      orderBy: { field: 'sbbh' },
      page: 1,
      pageSize: 500,
    });
    const now = new Date();
    const items = all.items.map((d) => {
      const careDays = n(d.careDays, 0);
      const calc = nextCareDate(d.initCareDate, careDays, now);
      return {
        sbbh: d.sbbh ?? d._key,
        sbmc: d.sbmc ?? '',
        sbgg: d.sbgg ?? '',
        gydm: d.gydm ?? '',
        useStatus: d.syzt ?? '',
        managerCode: d.managerCode ?? '',
        careDays,
        initCareDate: d.initCareDate ?? null,
        nextDue: calc.nextDue,
        overdueDays: calc.overdueDays,
        status: calc.status,
        mainParas: d.mainParas ?? '',
      };
    }).filter((x) => (wantStatus ? x.status === wantStatus : true));
    const start = (page - 1) * pageSize;
    // 覆盖度按**全量台账**统计（不能按过滤后结果算，否则 filtered=unknown 时恒为 0）
    const withCare = all.items.filter((d) => n(d.careDays, 0) > 0).length;
    return {
      items: items.slice(start, start + pageSize), total: items.length, page, pageSize,
      // 实测：100 台设备里只有 18 台维护了 careDays（保养间隔），其余算不出下次保养日 → status=unknown
      careCoverage: { withCareDays: withCare, total: all.items.length, unknown: all.items.length - withCare },
    };
  });

  routes.set('POST equipment/maintenance-plans', async (input) => {
    const b = bodyOf(input);
    const sbbh = need(str(b.sbbh), 'sbbh');
    await assertDevice(sbbh);
    const careDays = n(b.careDays, 0);
    if (careDays <= 0) throw pageFail('INVALID_CARE_DAYS', 'careDays 必须 > 0', 400);
    const planId = str(b.planId) ?? `MP-${sbbh}-${Date.now()}`;
    const store = storeOf();
    if (await store.has(KIND_EQUIP_MAINT_PLAN, planId)) {
      throw pageFail('ALREADY_EXISTS', `保养计划 ${planId} 已存在`, 409);
    }
    const doc = {
      planId, sbbh,
      careDays,
      initCareDate: need(str(b.initCareDate), 'initCareDate'),
      owner: str(b.owner) ?? '',
      items: Array.isArray(b.items) ? b.items : [],
      status: 'active',
      version: '1',
      _legacyRef: { kind: 'legacy.full.pubsbxx', key: sbbh },
      _history: [{ at: new Date().toISOString(), action: 'create', by: currentTenantId() }],
    };
    await store.insert(KIND_EQUIP_MAINT_PLAN, planId, doc);
    return { ...doc };
  });

  // ── 保养任务旅程：计划到期 → 生成任务 → 接单 ──────────────────
  routes.set('GET equipment/maintenance-journeys', async (input) => {
    const { query } = asPageInput(input);
    const page = num(query?.page, 1);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const sbbh = str(query?.sbbh);
    const store = storeOf();
    const tasks = await store.list<Record<string, unknown>>(KIND_EQUIP_MAINT_TASK, { limit: 2000 });
    const filtered = tasks
      .map((t) => ({ id: t.key, ...t.doc }))
      .filter((t) => (sbbh ? (t as { sbbh?: string }).sbbh === sbbh : true));
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length, page, pageSize,
      // 旅程起点：到期设备（真实台账算出），前端可直接渲染"该保养了"列
      dueDevices: (await (async () => {
        const all = await readLegacyPage<DeviceRow>(pool, { table: 'pubsbxx', page: 1, pageSize: 500, orderBy: { field: 'sbbh' } });
        const now = new Date();
        return all.items
          .map((d) => ({ sbbh: d.sbbh, sbmc: d.sbmc, careDays: n(d.careDays, 0), initCareDate: d.initCareDate, ...nextCareDate(d.initCareDate, n(d.careDays, 0), now) }))
          .filter((x) => x.status === 'overdue' || x.status === 'due_soon');
      })()),
    };
  });

  routes.set('POST equipment/maintenance-assignments/{}/accept', async (input) => {
    const id = need(paramsOf(input)['0'], 'assignmentId');
    const b = bodyOf(input);
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_EQUIP_MAINT_TASK, id);
    if (!cur) throw pageFail('NOT_FOUND', `保养任务 ${id} 不存在`, 404);
    const status = String(cur.doc.status ?? '');
    if (status === 'accepted' || status === 'done') {
      return { id, status, replayed: true };
    }
    if (status !== 'pending' && status !== 'assigned') {
      throw pageFail('INVALID_TRANSITION', `任务 ${id} 当前 ${status}，不能接单`, 409);
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_EQUIP_MAINT_TASK, id, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: 'accepted', assignedTo: str(b.assignee) ?? currentTenantId(),
      acceptedAt: new Date().toISOString(), version: next,
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, status: 'accepted', version: Number(next) };
  });

  // ── 调试任务路由（EquipmentTaskRouteApi）─────────────────────
  routes.set('GET equipment/task-routes', async (input) => {
    const { query } = asPageInput(input);
    const page = num(query?.page, 1);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const status = str(query?.status);
    const store = storeOf();
    const all = await store.list<Record<string, unknown>>(KIND_EQUIP_TASK, { limit: 2000 });
    const items = all.map((r) => ({ id: r.key, ...r.doc }))
      .filter((x) => (status ? (x as { status?: string }).status === status : true));
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize };
  });

  routes.set('POST equipment/task-routes/{}/accept', async (input) => {
    const id = need(paramsOf(input)['0'], 'taskId');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_EQUIP_TASK, id);
    if (!cur) throw pageFail('NOT_FOUND', `设备任务 ${id} 不存在`, 404);
    const status = String(cur.doc.status ?? '');
    if (status === 'accepted' || status === 'commissioning' || status === 'done') {
      return { id, status, replayed: true };
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_EQUIP_TASK, id, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: 'accepted', acceptedAt: new Date().toISOString(), version: next,
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, status: 'accepted', version: Number(next) };
  });

  routes.set('POST equipment/task-routes/{}/commissioning', async (input) => {
    const id = need(paramsOf(input)['0'], 'taskId');
    const b = bodyOf(input);
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_EQUIP_TASK, id);
    if (!cur) throw pageFail('NOT_FOUND', `设备任务 ${id} 不存在`, 404);
    const status = String(cur.doc.status ?? '');
    if (status === 'done') return { id, status, replayed: true };
    if (status !== 'accepted') {
      throw pageFail('INVALID_TRANSITION', `任务 ${id} 当前 ${status}，需先接单再记调试`, 409);
    }
    const result = need(str(b.result), 'result');
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const record = {
      at: new Date().toISOString(), by: str(b.operator) ?? currentTenantId(),
      result, params: b.params ?? null, note: str(b.note) ?? '',
    };
    const up = await store.patch<Record<string, unknown>>(KIND_EQUIP_TASK, id, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: 'done', version: next,
      commissioning: [...((d.commissioning as unknown[]) ?? []), record],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, status: 'done', version: Number(next), commissioning: record };
  });

  // ── 巡检（ReviewEquipmentWalkthroughApi / Service）───────────
  routes.set('GET equipment/walkthroughs', async (input) => {
    const { query } = asPageInput(input);
    const page = num(query?.page, 1);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const status = str(query?.status);
    const store = storeOf();
    const all = await store.list<Record<string, unknown>>(KIND_EQUIP_WALKTHROUGH, { limit: 2000 });
    const items = all.map((r) => ({ id: r.key, ...r.doc }))
      .filter((x) => (status ? (x as { status?: string }).status === status : true));
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize };
  });

  routes.set('GET equipment/walkthroughs/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_EQUIP_WALKTHROUGH, id);
    if (!cur) throw pageFail('NOT_FOUND', `巡检记录 ${id} 不存在`, 404);
    return { id, ...cur.doc };
  });

  routes.set('POST equipment/walkthroughs/{}/review', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const b = bodyOf(input);
    const decision = need(str(b.decision), 'decision');
    if (decision !== 'approve' && decision !== 'reject') {
      throw pageFail('INVALID_DECISION', 'decision 只能是 approve / reject', 400);
    }
    const comment = need(str(b.comment), 'comment');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_EQUIP_WALKTHROUGH, id);
    if (!cur) throw pageFail('NOT_FOUND', `巡检记录 ${id} 不存在`, 404);
    // 重复审核：同一结论回放，不同结论拒绝（老系统无此校验，是新增保护）
    const reviewed = cur.doc.review as { decision?: string } | undefined;
    if (reviewed?.decision) {
      if (reviewed.decision === decision) return { id, ...cur.doc, replayed: true };
      throw pageFail('DUPLICATE_REVIEW', `巡检 ${id} 已审核为 ${reviewed.decision}，不能改判 ${decision}`, 409);
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const review = { decision, comment, at: new Date().toISOString(), by: currentTenantId() };
    const up = await store.patch<Record<string, unknown>>(KIND_EQUIP_WALKTHROUGH, id, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: decision === 'approve' ? 'done' : 'rejected', review, version: next,
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, ...up };
  });

  return routes;
}
