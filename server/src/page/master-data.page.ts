/**
 * master-data.page.ts —— 主数据维护（客户 / 材料 / 部门 / 材料类别 / 地区 / 组织 / 班组 / 工艺）
 *
 * 覆盖第 2 步里 8 条"有真实数据、未做"的主数据单据动作：
 *   edit_khxx（pubkhxx 572）· edit_clxx（pubclxx 4,926）· edit_bmxx（pubbmxx 26）
 *   edit_cllb（pubcllb 65）· edit_dqxx（pubdqxx 10）· edit_dwxx（pubzcdw 1）
 *   edit_scbz（pubscbz 9）· edit_new_gyxx（pubgyxx 91）
 *
 * ## 为什么是 overlay 而不是"直接建主数据表"
 *
 * `legacy.full.*` 是导入基线，**只读**（写坏了就再也对不上老系统）。但主数据必须能改。
 * 所以采用 **overlay**：
 *   读取时 = legacy 原值 ⨁ masterOverlay 补丁
 *   写入时 = 只写 `masterOverlay`（kind 一条一个 code，doc 里存 action + patch + base 快照）
 *   回滚时 = 删掉对应 overlay，立刻回到老值
 *
 * 三条硬规则（写在这里防后人破坏）：
 *   ① **主键不可改**：改 code 等于"新建 + 停用旧"，不允许原地改，否则 overlay 与 legacy 对不上。
 *   ② **停用是软删**：`action='retire'` + retiredAt，历史单据仍能引用（老系统物理删会把历史引用打成孤儿）。
 *   ③ **base 快照必存**：每次 update 把改前值存进 overlay.base，否则"改了什么"无从追溯（老系统 czrz 也没记主数据变更）。
 *
 * 路由（`/api/tnet/master/...`）：
 *   GET    master/types                 支持的 8 类主数据 + 各自 legacy 表与行数
 *   GET    master/{type}                列表（默认剔除已停用；includeRetired=1 全给）
 *   GET    master/{type}/{code}         单条（含 overlay 生效后的值 + 是否被改过）
 *   POST   master/{type}                新建（写 overlay action=create）
 *   PATCH  master/{type}/{code}         修改（写 overlay action=update，必带 version）
 *   POST   master/{type}/{code}/retire  停用（写 overlay action=retire）
 *   POST   master/{type}/{code}/revive  恢复启用
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface MasterRouteDef {
  path: string;
  method: 'GET' | 'POST' | 'PATCH';
  kind: 'command' | 'query';
}

export const MASTER_PAGES: MasterRouteDef[] = [
  { path: 'master/types', method: 'GET', kind: 'query' },
  { path: 'master/{}/{}', method: 'GET', kind: 'query' },
  { path: 'master/{}', method: 'GET', kind: 'query' },
  { path: 'master/{}', method: 'POST', kind: 'command' },
  { path: 'master/{}/{}', method: 'PATCH', kind: 'command' },
  { path: 'master/{}/retire', method: 'POST', kind: 'command' },
  { path: 'master/{}/revive', method: 'POST', kind: 'command' },
];

export const KIND_MASTER_OVERLAY = 'masterOverlay';

interface MasterDef {
  type: string;
  table: string;
  codeField: string;
  nameField: string;
  label: string;
  /** 列表里展示的字段（字段名必须在真实表里存在） */
  columns: string[];
  /** 允许按这些字段过滤/搜索 */
  searchable: string[];
}

/**
 * 8 类主数据的字段映射 —— 每一列都对着真实表核对过（pubclxx 42 列 / pubkhxx 62 列 / pubbmxx 15 列…）。
 * 只挑"业务会看会用"的列投影，不整表透出（62 列里一半是 null 的财务参数）。
 */
export const MASTER_DEFS: MasterDef[] = [
  {
    type: 'customer', table: 'pubkhxx', codeField: 'khdm', nameField: 'khqc', label: '客户',
    columns: ['khdm', 'khjc', 'khqc', 'khlb', 'zjm', 'dqdm', 'jsfs', 'xyed', 'ywlb', 'lxr', 'lxrhometel', 'bankNo', 'taxRate', 'currencyType'],
    searchable: ['khdm', 'khjc', 'khqc', 'zjm'],
  },
  {
    type: 'material', table: 'pubclxx', codeField: 'cldm', nameField: 'clmc', label: '材料',
    columns: ['cldm', 'clmc', 'gg', 'cllb', 'jldw', 'hsdw', 'hsxs', 'scdm', 'wlsx', 'cljb', 'gxkz', 'zdcbl', 'stopFlag'],
    searchable: ['cldm', 'clmc', 'gg'],
  },
  {
    type: 'department', table: 'pubbmxx', codeField: 'bmdm', nameField: 'bmmc', label: '部门',
    columns: ['bmdm', 'bmmc', 'bmxz', 'bmrs', 'fatherBmdm', 'bmfzr', 'stopFlag'],
    searchable: ['bmdm', 'bmmc'],
  },
  {
    type: 'materialCategory', table: 'pubcllb', codeField: 'cllbdm', nameField: 'cllbmc', label: '材料类别',
    columns: ['cllbdm', 'cllbmc', 'cllbsx', 'levelFlag', 'fatherCllb'],
    searchable: ['cllbdm', 'cllbmc'],
  },
  {
    type: 'region', table: 'pubdqxx', codeField: 'dqdm', nameField: 'dqmc', label: '地区',
    columns: ['dqdm', 'dqmc', 'bz'],
    searchable: ['dqdm', 'dqmc'],
  },
  {
    type: 'company', table: 'pubzcdw', codeField: 'dwmc', nameField: 'dwmc', label: '组织/单位',
    columns: ['dwmc', 'dwjc', 'dz', 'dh', 'fzr', 'qysj'],
    searchable: ['dwmc', 'dwjc'],
  },
  {
    type: 'team', table: 'pubscbz', codeField: 'bzdm', nameField: 'bzmc', label: '生产班组',
    columns: ['bzdm', 'bzmc', 'bmdm', 'bzrs', 'bmfzr'],
    searchable: ['bzdm', 'bzmc'],
  },
  {
    type: 'craft', table: 'pubgyxx', codeField: 'gydm', nameField: 'gymc', label: '工艺',
    columns: ['gydm', 'gymc', 'zylx', 'gyOrder', 'costDay', 'bmGroupCode', 'endGydm', 'stopFlag', 'otherName'],
    searchable: ['gydm', 'gymc', 'otherName'],
  },
];

function defOf(type: string | undefined): MasterDef {
  const d = MASTER_DEFS.find((x) => x.type === type);
  if (!d) {
    throw pageFail('UNKNOWN_MASTER_TYPE', `未知主数据类型：${type}（支持 ${MASTER_DEFS.map((x) => x.type).join('/')}）`, 400);
  }
  return d;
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

interface OverlayDoc {
  type: string;
  code: string;
  action: 'create' | 'update' | 'retire';
  /**
   * 这条 overlay 是"新建的记录"还是"改的 legacy 记录"。
   * 必须存下来，不能靠"legacy 里查不查得到"推：列表带 keyword 时只加载了一页，
   * 拿本页 code 集合判断会把所有 update 误判成新建（实测踩过：搜 SMOKE 却返回客户 01）。
   */
  origin?: 'legacy' | 'new';
  patch: Record<string, unknown>;
  /** update/retire 时的改前值（用来回答"改了什么"和回滚） */
  base?: Record<string, unknown>;
  version: string;
  at: string;
  by: string;
}

export function createMasterDataHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
  const overlayKey = (type: string, code: string): string => `${type}:${code}`;

  /** 取一类主数据的全部 overlay（列表/合并只查一次）。 */
  const overlaysOf = async (type: string): Promise<Map<string, OverlayDoc>> => {
    const store = storeOf();
    const all = await store.list<OverlayDoc>(KIND_MASTER_OVERLAY, { limit: 20000 });
    const map = new Map<string, OverlayDoc>();
    for (const rec of all) {
      if (rec.doc?.type !== type) continue;
      map.set(String(rec.doc.code), rec.doc);
    }
    return map;
  };

  // ── 类型清单（前端下拉、也用于核对行数）──────────────────────
  routes.set('GET master/types', async () => {
    const out: Array<Record<string, unknown>> = [];
    for (const d of MASTER_DEFS) {
      const r = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`,
        [currentTenantId(), `legacy.full.${d.table}`]);
      const ov = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1 and kind=$2 and doc->>'type'=$3`,
        [currentTenantId(), KIND_MASTER_OVERLAY, d.type]);
      out.push({
        type: d.type, label: d.label, table: d.table,
        codeField: d.codeField, nameField: d.nameField,
        legacyRows: Number(r.rows[0]?.c ?? 0),
        overlayRows: Number(ov.rows[0]?.c ?? 0),
      });
    }
    return { items: out, total: out.length };
  });

  // ── 列表：legacy 分页 + overlay 合并 ────────────────────────
  routes.set('GET master/{}', async (input) => {
    const d = defOf(paramsOf(input)['0']);
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(500, num(query?.pageSize, 20));
    const includeRetired = str(query?.includeRetired) === '1';
    const overlays = await overlaysOf(d.type);
    // 停用过滤推到 SQL：先在内存筛会把分页/总数算错（第 4,926 行材料表尤其明显）
    const retiredCodes = [...overlays.values()].filter((o) => o.action === 'retire').map((o) => o.code);

    const legacy = await readLegacyPage<Record<string, unknown>>(pool, {
      table: d.table,
      keyword: { fields: d.searchable, value: str(query?.keyword) },
      orderBy: { field: d.codeField },
      page, pageSize,
      columns: d.columns,
      exclude: !includeRetired && retiredCodes.length ? { field: d.codeField, values: retiredCodes } : undefined,
    });

    const merge = (base: Record<string, unknown>, code: string): Record<string, unknown> => {
      const ov = overlays.get(code);
      const merged: Record<string, unknown> = { ...base };
      if (ov?.action === 'update') Object.assign(merged, ov.patch);
      if (ov?.action === 'retire') merged.retired = true;
      merged._overlay = ov ? { action: ov.action, at: ov.at, by: ov.by, version: ov.version } : null;
      return merged;
    };

    const items = legacy.items.map((row) => {
      const code = String(row[d.codeField] ?? row._key ?? '');
      return merge(row, code);
    }).filter((x) => (includeRetired ? true : x.retired !== true));

    // 新建记录（origin='new'）追加进列表；origin 缺失的老 overlay 按 action 推断。
    // 用 origin 而不是 action 判定：新建的记录被改过后 action 会变成 update，
    // 用 action 判会让它"消失"（实测踩过两次）。
    const kw = str(query?.keyword)?.toLowerCase();
    const isNew = (o: OverlayDoc): boolean => (o.origin ?? (o.action === 'create' ? 'new' : 'legacy')) === 'new';
    const created = [...overlays.values()]
      .filter((o) => isNew(o) && (includeRetired || o.action !== 'retire'))
      .map((o) => ({ ...o.patch, _overlay: { action: o.action, at: o.at, by: o.by, version: o.version } }))
      .filter((row) => {
        if (!kw) return true;
        // keyword 对新建记录同样生效（否则搜什么都能看到全部新建项）
        return d.searchable.some((f) => String((row as Record<string, unknown>)[f] ?? '').toLowerCase().includes(kw));
      });

    return {
      type: d.type, label: d.label,
      items: [...created, ...items], total: legacy.total + created.length,
      page, pageSize,
      legacyRows: legacy.total, createdRows: created.length,
      note: '值 = legacy 原值 ⨁ overlay；retired 的不在默认列表里',
    };
  });

  // ── 单条 ───────────────────────────────────────────────────
  routes.set('GET master/{}/{}', async (input) => {
    const d = defOf(paramsOf(input)['0']);
    const code = need(paramsOf(input)['1'], 'code');
    const store = storeOf();
    const ov = await store.get<OverlayDoc>(KIND_MASTER_OVERLAY, overlayKey(d.type, code));
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and doc->>'${d.codeField}'=$3 limit 1`,
      [currentTenantId(), `legacy.full.${d.table}`, code]);
    if (!r.rowCount && !ov) {
      throw pageFail('NOT_FOUND', `${d.label} ${code} 不存在（legacy 与 overlay 都没有）`, 404);
    }
    const base = r.rows[0]
      ? Object.fromEntries(d.columns.map((c) => [c, r.rows[0].doc[c] ?? null]))
      : {};
    const merged: Record<string, unknown> = { ...base };
    if (ov) {
      if (ov.doc.action === 'update') Object.assign(merged, ov.doc.patch);
      if (ov.doc.action === 'retire') merged.retired = true;
      if (ov.doc.action === 'create') Object.assign(merged, ov.doc.patch);
    }
    return {
      type: d.type, label: d.label, masterCode: code,
      item: merged,
      legacy: r.rowCount ? base : null,
      overlay: ov ? ov.doc : null,
      modified: Boolean(ov && ov.doc.action !== 'create'),
    };
  });

  // ── 新建（只写 overlay）────────────────────────────────────
  routes.set('POST master/{}', async (input) => {
    const d = defOf(paramsOf(input)['0']);
    const b = bodyOf(input);
    const code = need(str(b[d.codeField]) ?? str(b.code) ?? str(b.masterCode), d.codeField);
    const name = need(str(b[d.nameField]) ?? str(b.name), d.nameField);
    const store = storeOf();
    const key = overlayKey(d.type, code);
    // legacy 已有 → 不允许"新建"，否则一个 code 两套值
    const exist = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind=$2 and doc->>'${d.codeField}'=$3`,
      [currentTenantId(), `legacy.full.${d.table}`, code]);
    if (Number(exist.rows[0]?.c ?? 0) > 0) {
      throw pageFail('ALREADY_EXISTS', `${d.label} ${code} 在 legacy 已存在，请用 PATCH 修改`, 409);
    }
    if (await store.has(KIND_MASTER_OVERLAY, key)) {
      throw pageFail('ALREADY_EXISTS', `${d.label} ${code} 已新建过（overlay 存在）`, 409);
    }
    const patch: Record<string, unknown> = {};
    for (const c of d.columns) {
      if (b[c] !== undefined) patch[c] = b[c];
    }
    patch[d.codeField] = code;
    patch[d.nameField] = name;
    const doc: OverlayDoc = {
      type: d.type, code, action: 'create', origin: 'new', patch,
      version: '1', at: new Date().toISOString(), by: currentTenantId(),
    };
    await store.insert(KIND_MASTER_OVERLAY, key, doc);
    return { type: d.type, masterCode: code, item: patch, action: 'create', version: 1 };
  });

  // ── 修改（必须带 version，防并发覆盖）───────────────────────
  routes.set('PATCH master/{}/{}', async (input) => {
    const d = defOf(paramsOf(input)['0']);
    const code = need(paramsOf(input)['1'], 'code');
    const b = bodyOf(input);
    const store = storeOf();
    const key = overlayKey(d.type, code);

    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind=$2 and doc->>'${d.codeField}'=$3 limit 1`,
      [currentTenantId(), `legacy.full.${d.table}`, code]);
    const cur = await store.get<OverlayDoc>(KIND_MASTER_OVERLAY, key);
    if (!r.rowCount && !cur) throw pageFail('NOT_FOUND', `${d.label} ${code} 不存在`, 404);

    // 主键不可改（改了 overlay 与 legacy 就对不上）
    if (b[d.codeField] !== undefined && String(b[d.codeField]) !== code) {
      throw pageFail('KEY_IMMUTABLE', `主键 ${d.codeField} 不可修改（要换主键请新建+停用旧）`, 400);
    }

    // 当前值基线：改过的用 (base ⨁ patch)；新建的用自身 patch（legacy 里没有它）；
    // 都没改过的用 legacy 原值。基线错了会导致"每次提交都算有变化"。
    const baseNow = cur?.doc.action === 'update'
      ? { ...(cur.doc.base ?? {}), ...cur.doc.patch }
      : cur?.doc.action === 'create'
        ? { ...cur.doc.patch }
        : (r.rows[0] ? Object.fromEntries(d.columns.map((c) => [c, r.rows[0].doc[c] ?? null])) : {});
    const expected = str(b.version) ?? '0';
    const curVersion = cur ? String(cur.doc.version) : '0';
    if (expected !== curVersion) {
      throw pageFail('VERSION_CONFLICT', `版本不符：期望 ${expected}，当前 ${curVersion}`, 409);
    }
    // 必须带上已有 patch：新建记录的 patch 就是它的全部字段，
    // 只写"本次改的字段"会把它其余字段抹掉（实测踩过：新建客户改了个联系人后，客户名和编码消失）
    const patch: Record<string, unknown> = cur && cur.doc.action !== 'retire' ? { ...cur.doc.patch } : {};
    let changed = 0;
    for (const c of d.columns) {
      if (c === d.codeField) continue;
      if (b[c] === undefined) continue;
      if (JSON.stringify(baseNow[c] ?? null) === JSON.stringify(b[c] ?? null)) continue;
      patch[c] = b[c];
      changed += 1;
    }
    if (changed === 0) {
      return { type: d.type, masterCode: code, changed: 0, item: { ...baseNow, ...patch }, note: '无字段变化' };
    }
    const nextVersion = String(Number(curVersion) + 1);
    const prevOrigin = cur?.doc.origin ?? (cur?.doc.action === 'create' ? 'new' : 'legacy');
    const doc: OverlayDoc = {
      type: d.type, code, action: 'update',
      origin: cur ? prevOrigin : 'legacy',
      patch,
      base: cur?.doc.action === 'update' ? cur.doc.base : baseNow,
      version: nextVersion, at: new Date().toISOString(), by: currentTenantId(),
    };
    if (cur) await store.put(KIND_MASTER_OVERLAY, key, doc);
    else await store.insert(KIND_MASTER_OVERLAY, key, doc);
    return { type: d.type, masterCode: code, changed, version: Number(nextVersion), item: { ...baseNow, ...patch } };
  });

  // ── 停用 / 恢复 ────────────────────────────────────────────
  routes.set('POST master/{}/retire', async (input) => {
    const d = defOf(paramsOf(input)['0']);
    const b = bodyOf(input);
    const code = need(str(b.code) ?? str(b.masterCode), 'code');
    const store = storeOf();
    const key = overlayKey(d.type, code);
    const cur = await store.get<OverlayDoc>(KIND_MASTER_OVERLAY, key);
    if (cur?.doc.action === 'retire') return { type: d.type, masterCode: code, retired: true, replayed: true };
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind=$2 and doc->>'${d.codeField}'=$3 limit 1`,
      [currentTenantId(), `legacy.full.${d.table}`, code]);
    if (!r.rowCount && !cur) throw pageFail('NOT_FOUND', `${d.label} ${code} 不存在`, 404);
    // 当前值基线：改过的用 (base ⨁ patch)；新建的用自身 patch（legacy 里没有它）；
    // 都没改过的用 legacy 原值。基线错了会导致"每次提交都算有变化"。
    const baseNow = cur?.doc.action === 'update'
      ? { ...(cur.doc.base ?? {}), ...cur.doc.patch }
      : cur?.doc.action === 'create'
        ? { ...cur.doc.patch }
        : (r.rows[0] ? Object.fromEntries(d.columns.map((c) => [c, r.rows[0].doc[c] ?? null])) : {});
    const doc: OverlayDoc = {
      type: d.type, code, action: 'retire',
      origin: cur?.doc.origin ?? (cur?.doc.action === 'create' ? 'new' : 'legacy'),
      // 新建记录的 patch 就是它的全部数据，停用时**不能清空**（清了就再也恢复不回来）
      patch: cur ? cur.doc.patch : {},
      base: cur?.doc.action === 'update' ? cur.doc.base : baseNow,
      version: String(Number(cur ? cur.doc.version : 0) + 1),
      at: new Date().toISOString(), by: currentTenantId(),
    };
    if (cur) await store.put(KIND_MASTER_OVERLAY, key, doc);
    else await store.insert(KIND_MASTER_OVERLAY, key, doc);
    return { type: d.type, masterCode: code, retired: true, reason: str(b.reason) ?? '', version: Number(doc.version) };
  });

  routes.set('POST master/{}/revive', async (input) => {
    const d = defOf(paramsOf(input)['0']);
    const b = bodyOf(input);
    const code = need(str(b.code) ?? str(b.masterCode), 'code');
    const store = storeOf();
    const key = overlayKey(d.type, code);
    const cur = await store.get<OverlayDoc>(KIND_MASTER_OVERLAY, key);
    if (!cur) return { type: d.type, masterCode: code, retired: false, replayed: true, note: '无 overlay，本来就是启用状态' };
    if (cur.doc.action !== 'retire') return { type: d.type, masterCode: code, retired: false, replayed: true };
    // 恢复要分三种情况，混了会让记录消失（实测踩过）：
    //   a) legacy 里有这个 code 且被改过 → 回到 update
    //   b) legacy 里有但没改过        → 删 overlay，回到原值
    //   c) legacy 里没有（本身就是新建的）→ 回到 create
    // 这里 action 一定是 'retire'（上面已提前返回），推断不了 origin，缺省按 legacy 处理
    const origin = cur.doc.origin ?? 'legacy';
    const hasLegacy = origin === 'legacy';
    const hasPatch = Object.keys(cur.doc.patch ?? {}).length > 0;
    if (!hasLegacy) {
      await store.put(KIND_MASTER_OVERLAY, key, {
        ...cur.doc, action: 'create', origin: 'new',
        version: String(Number(cur.doc.version) + 1),
        at: new Date().toISOString(), by: currentTenantId(),
      });
    } else if (hasPatch) {
      await store.put(KIND_MASTER_OVERLAY, key, {
        ...cur.doc, action: 'update',
        version: String(Number(cur.doc.version) + 1),
        at: new Date().toISOString(), by: currentTenantId(),
      });
    } else {
      await store.remove(KIND_MASTER_OVERLAY, key);
    }
    return { type: d.type, masterCode: code, retired: false, version: Number(cur.doc.version) + 1 };
  });

  return routes;
}
