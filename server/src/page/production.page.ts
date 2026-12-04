/**
 * production.page.ts —— 报工/完工（老系统数据量最大的一环：307,199 明细 / 459,860 工人行）
 *
 * 语义来源：`edit_2026FinishDetails`（584 行、48 个参数，2026-02 版，现行）。
 *
 * 从老过程读出的四条真实语义，每条都用数据验证过：
 *
 *   ① **报工就是流转**：一行报工记的是 `importGydm（来源工序）→ gydm（去向工序）`，
 *      同时带 `cataImportBmdm → cataOutputBmdm`（部门流转）。在制结存由它驱动
 *      （`cacu_flow_wlGyStore` 正是被报工调用的）。
 *      实测 `produceFinishDetails.gydm`：4×50,709 / 5×31,618 / 25×22,984 / **00×12,171** …（成型工序 00 真在用）。
 *
 *   ② **模具产量按几何算，不是手填**：
 *      `totalWeight += (stickQuantity × stickLen × (d/2)² × π × 2.7 × 0.7) / 1e9`
 *      只有 `gydm='00'` **且** import=output 工序 **且** 进出部门相同 且 `modelFunction='生产'` 才回写。
 *      实测 `clshdnr` 2,642 行中 776 行 totalWeight>0 → 这条路径真实生效（非全量，因条件严格）。
 *
 *   ③ **`testCount` 的回写永远不触发**：源码写 `when @modelFunction='试模'`，
 *      而实测 `modelFunction` 只有 生产×305,842 / 返工×1,356 / **试样×1** —— **没有"试模"这个值**，
 *      所以 testCount 恒为 0（实测 testCount>0 的行数 = 0）。新系统用 `modelFunction` 原值不做映射。
 *
 *   ④ **三张子表都以 (flowVouId, flowVouCx) 为键**：produceFinishDetails / produceWorkers / produceDutyBm，
 *      del 时三者都做 `cx = cx - 1 where cx > @cx` 级联重排。新系统用 lineNo 稳定值。
 *
 * 老系统**没有**的能力（新系统新增，显式标注）：
 *   - 报工不校验订单余量（可以无限报）→ 新系统校验 `completedQty <= qty`
 *   - 工人工时是纯文本（`workers` 230,877 行逗号分隔姓名）→ 新系统生成结构化 laborEntry
 *
 * 路由：
 *   POST /api/tnet/production/reports/draft      建报工单
 *   POST /api/tnet/production/reports/{}/confirm 确认（库存变动 + 模具产出 + 订单完工累计）
 *   POST /api/tnet/production/reports/{}/cancel  取消（冲销库存、回退累计）
 *   GET  /api/tnet/production/reports/{}         查报工单
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { KIND_ORDER } from './legacy-write.page.js';
import { KIND_MOLD_USAGE } from './mold.page.js';

export interface ProductionRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PRODUCTION_PAGES: ProductionRouteDef[] = [
  { path: 'production/reports/draft', method: 'POST', kind: 'command' },
  { path: 'production/reports/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'production/reports/{}/cancel', method: 'POST', kind: 'command' },
  { path: 'production/reports/{}', method: 'GET', kind: 'query' },
];

export const KIND_PRODUCTION_REPORT = 'productionReport';
/** 工时分摊（新能力：老系统把工人写在文本列里） */
export const KIND_LABOR_ENTRY = 'laborEntry';

export interface ReportWorker {
  employeeCode: string;
  /** 分摊分钟数；不传则按人数均分 workMinutes */
  allocatedMinutes?: number;
  isLeader?: boolean;
}

export interface ReportLine {
  lineNo: number;
  /** 物料（老 wldm） */
  itemCode: string;
  /** 型材号（老 pmno），参与在制结存键 */
  specNo?: string;
  /** 去向工序（老 gydm）；'00' 是成型工序 */
  toOperation: string;
  /** 来源工序（老 importGydm） */
  fromOperation?: string;
  /** 去向部门（老 cataOutputBmdm） */
  toDepartment?: string;
  /** 来源部门（老 cataImportBmdm） */
  fromDepartment?: string;
  qty: number;
  weightKg?: number;
  /** 0 合格 / 1 不良 / 2 报废（实测 277,620 / 3,509 / 26,070） */
  qaState: number;
  lotNo?: string;
  heatNo?: string;
  boxNo?: string;
  lengthMm?: number;
  colorCode?: string;
  /** 排料支数（模具产量公式的分母） */
  stickQuantity?: number;
  stickLenMm?: number;
  stickDiameterMm?: number;
  moldCode?: string;
  /** 生产 / 返工 / 试样（实测三值） */
  modelFunction?: string;
  teamCode?: string;
  equipmentCode?: string;
  /** 工时（分钟）与工人分摊 */
  workMinutes?: number;
  workers?: ReportWorker[];
  /** 绑定订单（新能力：回写订单行完工数） */
  orderNo?: string;
  orderLineNo?: number;
  remark?: string;
  /** 工序作业类型（老 zylx，库存符号规则要用） */
  jobType?: string;
  conversionWorkshop?: boolean;
  storePosition?: string;
  sourcePosition?: string;
}

export interface ProductionReportDoc {
  reportNo: string;
  reportedOn: string;
  reportedBy?: string;
  status: 'draft' | 'confirmed' | 'cancelled';
  version: string;
  lines: ReportLine[];
  /** 确认后的执行结果（库存变动键、模具回写、订单回写） */
  effects?: Array<Record<string, unknown>>;
  _history: Array<Record<string, unknown>>;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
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
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw pageFail('INVALID_NUMBER', `不是合法数字：${String(v)}`, 400);
  return n;
}

/**
 * 模具产出重量 —— 与老过程逐字对齐：`qty × len × (d/2)² × π × 2.7 × 0.7 / 1e9`
 *
 * **单位是吨，不是 kg**：体积 mm³ /1e9 = m³，再 ×2.7（铝密度 t/m³）即得吨。
 * 实测 `clshdnr.totalWeight` 776 行：0.0051 ~ 29.57，均值 **4.34** —— 一个模具累计产出几十吨，
 * 与"吨"吻合（若按 kg 则该模具只做了 4 公斤，不可能）。
 * 0.7 是成品率。
 *
 * 新系统内部统一用 kg（见 mold usage 的 outputWeightKg），所以写入时 ×1000。
 */
export function moldOutputWeightTon(stickQuantity: number, stickLenMm: number, stickDiameterMm: number): number {
  const r = stickDiameterMm / 2;
  const v = stickQuantity * stickLenMm * r * r * Math.PI * 2.7 * 0.7 / 1e9;
  return Math.round(v * 10000) / 10000;
}

/** 是否满足老系统回写模具产量的四个条件 */
export function shouldWriteMoldOutput(l: ReportLine): boolean {
  return l.toOperation === '00'
    && (l.fromOperation ?? '') === '00'
    && (l.fromDepartment ?? '') === (l.toDepartment ?? '')
    && (l.modelFunction ?? '') === '生产'
    && Boolean(l.moldCode);
}

export function createProductionHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('POST production/reports/draft', async (input) => {
    const b = bodyOf(input);
    const reportNo = need(str(b.reportNo), 'reportNo');
    const reportedOn = need(str(b.reportedOn), 'reportedOn');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '报工单至少一行', 400);

    const lines: ReportLine[] = rawLines.map((r, idx) => {
      const itemCode = need(str(r.itemCode), `lines[${idx}].itemCode`);
      const toOperation = need(str(r.toOperation), `lines[${idx}].toOperation`);
      const qty = num(r.qty);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${idx}].qty 必须大于 0`, 400);
      const qaState = num(r.qaState, 0);
      if (![0, 1, 2].includes(qaState)) {
        throw pageFail('INVALID_QA_STATE', `lines[${idx}].qaState 只能是 0 合格 / 1 不良 / 2 报废`, 400);
      }
      const workersRaw = Array.isArray(r.workers) ? (r.workers as Record<string, unknown>[]) : [];
      const workers: ReportWorker[] = workersRaw.map((w) => ({
        employeeCode: need(str(w.employeeCode), `lines[${idx}].workers[].employeeCode`),
        allocatedMinutes: w.allocatedMinutes === undefined ? undefined : num(w.allocatedMinutes),
        isLeader: w.isLeader === true,
      }));
      return {
        lineNo: idx + 1,
        itemCode,
        specNo: str(r.specNo) ?? '',
        toOperation,
        fromOperation: str(r.fromOperation),
        toDepartment: str(r.toDepartment),
        fromDepartment: str(r.fromDepartment),
        qty,
        weightKg: r.weightKg === undefined ? undefined : num(r.weightKg),
        qaState,
        lotNo: str(r.lotNo),
        heatNo: str(r.heatNo),
        boxNo: str(r.boxNo),
        lengthMm: r.lengthMm === undefined ? undefined : num(r.lengthMm),
        colorCode: str(r.colorCode),
        stickQuantity: r.stickQuantity === undefined ? undefined : num(r.stickQuantity),
        stickLenMm: r.stickLenMm === undefined ? undefined : num(r.stickLenMm),
        stickDiameterMm: r.stickDiameterMm === undefined ? undefined : num(r.stickDiameterMm),
        moldCode: str(r.moldCode),
        modelFunction: str(r.modelFunction) ?? '生产',
        teamCode: str(r.teamCode),
        equipmentCode: str(r.equipmentCode),
        workMinutes: r.workMinutes === undefined ? undefined : num(r.workMinutes),
        workers,
        orderNo: str(r.orderNo),
        orderLineNo: r.orderLineNo === undefined ? undefined : num(r.orderLineNo),
        remark: str(r.remark),
        jobType: str(r.jobType) ?? '00',
        conversionWorkshop: r.conversionWorkshop === true,
        storePosition: str(r.storePosition),
        sourcePosition: str(r.sourcePosition),
      };
    });

    const store = storeOf();
    if (await store.has(KIND_PRODUCTION_REPORT, reportNo)) {
      throw pageFail('ALREADY_EXISTS', `报工单 ${reportNo} 已存在`, 409);
    }
    const doc: ProductionReportDoc = {
      reportNo, reportedOn, reportedBy: str(b.reportedBy) || currentTenantId(),
      status: 'draft', version: '1', lines,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_PRODUCTION_REPORT, reportNo, doc);
    return {
      reportNo, status: 'draft', version: v, lineCount: lines.length,
      totalQty: Math.round(lines.reduce((s, l) => s + l.qty, 0) * 1000) / 1000,
    };
  });

  routes.set('POST production/reports/{}/confirm', async (input) => {
    const reportNo = need(paramsOf(input)['0'], 'reportNo');
    // 2026-12-05：确认报工跨 5 类写入（在制结存/movement、模具用量、工时、订单行、报工单 CAS），
    // 原无事务且补偿全在 CAS 之前；并发两次确认会重复累加在制与订单已完工量。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<ProductionReportDoc>(KIND_PRODUCTION_REPORT, reportNo);
    if (!cur) throw pageFail('NOT_FOUND', `报工单 ${reportNo} 不存在`, 404);
    if (cur.doc.status !== 'draft') {
      throw pageFail('INVALID_TRANSITION', `报工单 ${reportNo} 当前 ${cur.doc.status}，不能确认`, 409);
    }

    const effects: Array<Record<string, unknown>> = [];
    const tenant = currentTenantId();

    // ── ① 订单余量预检（老系统没有，靠人工看） ──
    const orderBumps = new Map<string, number>(); // `${orderNo}#${lineNo}` → 累计本次
    for (const l of cur.doc.lines) {
      if (!l.orderNo || !l.orderLineNo) continue;
      if (l.qaState !== 0) continue;
      const k = `${l.orderNo}#${l.orderLineNo}`;
      orderBumps.set(k, (orderBumps.get(k) ?? 0) + l.qty);
    }
    for (const [k, add] of orderBumps) {
      const [orderNo, lineNoStr] = k.split('#');
      const od = await store.get<{ lines: Array<{ lineNo: number; qty: number; completedQty?: number }>; version: string }>(
        KIND_ORDER, orderNo!);
      if (!od) throw pageFail('ORDER_NOT_FOUND', `订单 ${orderNo} 不存在`, 404);
      const ln = od.doc.lines.find((x) => x.lineNo === Number(lineNoStr));
      if (!ln) throw pageFail('ORDER_LINE_NOT_FOUND', `订单 ${orderNo} 无第 ${lineNoStr} 行`, 404);
      const after = (ln.completedQty ?? 0) + add;
      if (after > ln.qty) {
        throw pageFail('OVER_PRODUCTION',
          `订单 ${orderNo} 行 ${lineNoStr} 超报工：订单 ${ln.qty}，已完工 ${ln.completedQty ?? 0}，本次 ${add}`, 409);
      }
    }

    // ── ② 逐行：在制结存变动（复用 stockMovement 的符号规则） ──
    for (const l of cur.doc.lines) {
      const sameOperation = l.fromOperation === undefined ? true : l.fromOperation === l.toOperation;
      const sameDepartment = l.fromDepartment === undefined
        ? true
        : l.fromDepartment === l.toDepartment;
      const bkey = `${l.itemCode}#${l.toOperation}#${l.toDepartment ?? 'default'}#${l.specNo ?? ''}`;
      // 符号规则与 cacu_flow_wlGyStore 一致：成型同工序 +1、流转 -1、报废分场景
      const sign = resolveSign({
        sameOperation,
        sameDepartment,
        conversionWorkshop: l.conversionWorkshop === true,
        jobType: l.jobType ?? '00',
        qaState: l.qaState,
        hasSourcePosition: Boolean(l.sourcePosition),
      });
      const delta = sign * l.qty;
      if (sign !== 0) {
        await client.query(
          `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
           values ($1,'inventoryBalance',$2,
                   jsonb_build_object('quantity',$3::numeric,'wldm',$4::text,'gydm',$5::text,'bmdm',$6::text,'pmno',$7::text),
                   1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
           on conflict (tenant_id,kind,key) do update
              set doc = jsonb_set(records_data.doc,'{quantity}',
                    to_jsonb(coalesce((records_data.doc->>'quantity')::numeric,0) + $3::numeric)),
                  version = records_data.version + 1, updated_at = CURRENT_TIMESTAMP`,
          [tenant, bkey, delta, l.itemCode, l.toOperation, l.toDepartment ?? 'default', l.specNo ?? ''],
        );
      }
      await store.insert('inventoryMovement', `${bkey}#${reportNo}#${l.lineNo}`, {
        balanceKey: bkey, wldm: l.itemCode, gydm: l.toOperation,
        bmdm: l.toDepartment ?? 'default', pmno: l.specNo ?? '',
        quantity: l.qty, sign, delta,
        reason: sign === 0 ? '报工不改变在制结存（同工序非成型/转制车间/调库位）' : '报工流转',
        sameOperation, sameDepartment, qaState: l.qaState,
        refKind: KIND_PRODUCTION_REPORT, refKey: reportNo, refLine: l.lineNo, version: '1',
      });

      // ── ③ 模具产出（严格四条件，与老过程一致） ──
      let moldEffect: Record<string, unknown> | null = null;
      if (shouldWriteMoldOutput(l)) {
        const ton = moldOutputWeightTon(l.stickQuantity ?? 0, l.stickLenMm ?? 0, l.stickDiameterMm ?? 0);
        const w = Math.round(ton * 1000 * 1000) / 1000; // 吨 → kg（新系统统一 kg）
        if (w > 0) {
          const open = await client.query(
            `select key, doc from records_data
              where tenant_id=$1 and kind=$2 and doc->>'moldCode'=$3 and doc->>'state'='08' limit 1`,
            [tenant, KIND_MOLD_USAGE, l.moldCode]);
          if (open.rowCount) {
            const row = open.rows[0];
            const d = row.doc as { outputWeightKg: number; version?: string };
            await store.patch<Record<string, unknown>>(KIND_MOLD_USAGE, row.key, String(d.version ?? '1'),
              (old) => ({
                ...old,
                outputWeightKg: Number(old.outputWeightKg ?? 0) + w,
                version: String(Number(old.version ?? '1') + 1),
              }));
            moldEffect = { moldCode: l.moldCode, addedWeightKg: w, batchKey: row.key };
          } else {
            moldEffect = { moldCode: l.moldCode, addedWeightKg: 0, skipped: '该模具没有使用中的批次' };
          }
        }
      }

      // ── ④ 工时分摊（新能力：老系统工人是文本） ──
      let laborKeys: string[] = [];
      if (l.workers?.length && (l.workMinutes ?? 0) > 0) {
        const total = l.workMinutes!;
        const explicit = l.workers.reduce((s, w) => s + (w.allocatedMinutes ?? 0), 0);
        const restCount = l.workers.filter((w) => w.allocatedMinutes === undefined).length;
        const each = restCount ? Math.round(((total - explicit) / restCount) * 100) / 100 : 0;
        laborKeys = [];
        for (const w of l.workers) {
          const key = `${reportNo}#${l.lineNo}#${w.employeeCode}`;
          await store.insert(KIND_LABOR_ENTRY, key, {
            reportNo, lineNo: l.lineNo, employeeCode: w.employeeCode,
            itemCode: l.itemCode, operationCode: l.toOperation,
            allocatedMinutes: w.allocatedMinutes ?? each, isLeader: w.isLeader === true,
            teamCode: l.teamCode, businessDate: cur.doc.reportedOn, version: '1',
          });
          laborKeys.push(key);
        }
      }

      effects.push({
        lineNo: l.lineNo, sign, delta, balanceKey: bkey,
        mold: moldEffect, laborEntries: laborKeys.length,
      });
    }

    // ── ⑤ 订单完工累计（只算合格） ──
    const orderResults: Array<Record<string, unknown>> = [];
    for (const [k, add] of orderBumps) {
      const [orderNo, lineNoStr] = k.split('#');
      const od = await store.get<{ lines: Array<Record<string, unknown> & { lineNo: number; completedQty?: number }>; version: string; _history?: unknown[] }>(
        KIND_ORDER, orderNo!);
      if (!od) continue;
      const next = String(Number(od.doc.version) + 1);
      const up = await store.patch<typeof od.doc>(KIND_ORDER, orderNo!, od.doc.version, (d) => ({
        ...d,
        lines: d.lines.map((x) => (x.lineNo === Number(lineNoStr)
          ? { ...x, completedQty: (x.completedQty ?? 0) + add }
          : x)),
        version: next,
        _history: [...(d._history ?? []), {
          at: new Date().toISOString(), action: 'productionReport',
          by: currentTenantId(), lineNo: Number(lineNoStr), qty: add, reportNo,
        }],
      }));
      if (up) {
        orderResults.push({
          orderNo, lineNo: Number(lineNoStr),
          completedQty: (up.lines.find((x) => x.lineNo === Number(lineNoStr))!.completedQty),
        });
      }
    }

    const nextVersion = String(Number(cur.doc.version) + 1);
    const updated = await store.patch<ProductionReportDoc>(KIND_PRODUCTION_REPORT, reportNo, cur.doc.version, (d) => ({
      ...d, status: 'confirmed', version: nextVersion, effects,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'confirm', by: currentTenantId(),
        from: 'draft', to: 'confirmed', lines: d.lines.length,
      }],
    }));
      if (!updated) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return {
        reportNo, status: 'confirmed', version: Number(nextVersion),
        effects, orderBumps: orderResults,
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if ((e as { code?: string }).code === 'RECORD_ALREADY_EXISTS') {
        throw pageFail('VERSION_CONFLICT', '报工单已被并发确认，请刷新后重试', 409);
      }
      throw e;
    } finally {
      client.release();
    }
  });

  routes.set('POST production/reports/{}/cancel', async (input) => {
    const reportNo = need(paramsOf(input)['0'], 'reportNo');
    // 2026-12-05：同 confirm——冲销跨 5 类写入且都在 CAS 之前，并发会重复冲销。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<ProductionReportDoc>(KIND_PRODUCTION_REPORT, reportNo);
    if (!cur) throw pageFail('NOT_FOUND', `报工单 ${reportNo} 不存在`, 404);
    if (cur.doc.status !== 'confirmed') {
      throw pageFail('INVALID_TRANSITION', `报工单 ${reportNo} 当前 ${cur.doc.status}，只能取消已确认的`, 409);
    }
    const tenant = currentTenantId();
    const reverted: Array<Record<string, unknown>> = [];

    // 逐行冲销库存 + 模具 + 订单
    for (const l of cur.doc.lines) {
      const ef = cur.doc.effects?.find((e) => e.lineNo === l.lineNo) as
        | { sign: number; delta: number; balanceKey: string; mold?: { moldCode: string; addedWeightKg: number; batchKey?: string } }
        | undefined;
      if (!ef) continue;
      if (ef.sign !== 0) {
        await client.query(
          `update records_data
              set doc = jsonb_set(doc,'{quantity}', to_jsonb(coalesce((doc->>'quantity')::numeric,0) - $3::numeric)),
                  version = version + 1, updated_at = CURRENT_TIMESTAMP
            where tenant_id=$1 and kind='inventoryBalance' and key=$2`,
          [tenant, ef.balanceKey, ef.delta],
        );
      }
      const mvKey = `${ef.balanceKey}#${reportNo}#${l.lineNo}`;
      const mv = await store.get<{ version?: string }>('inventoryMovement', mvKey);
      if (mv) {
        await store.patch<Record<string, unknown>>('inventoryMovement', mvKey, String(mv.doc.version ?? '1'),
          (d) => ({ ...d, reversed: true, version: '2' }));
      }
      if (ef.mold?.batchKey && ef.mold.addedWeightKg) {
        const mu = await store.get<{ outputWeightKg: number; version?: string }>(KIND_MOLD_USAGE, ef.mold.batchKey);
        if (mu) {
          await store.patch<Record<string, unknown>>(KIND_MOLD_USAGE, ef.mold.batchKey, String(mu.doc.version ?? '1'),
            (d) => ({
              ...d,
              outputWeightKg: Math.max(0, Number(d.outputWeightKg ?? 0) - ef.mold!.addedWeightKg),
              version: String(Number(d.version ?? '1') + 1),
            }));
        }
      }
      for (const w of l.workers ?? []) {
        await store.remove(KIND_LABOR_ENTRY, `${reportNo}#${l.lineNo}#${w.employeeCode}`);
      }
      reverted.push({ lineNo: l.lineNo, delta: -ef.delta, mold: ef.mold ?? null });
    }

    // 订单完工数回退
    const orderReverts: Array<Record<string, unknown>> = [];
    const agg = new Map<string, number>();
    for (const l of cur.doc.lines) {
      if (!l.orderNo || !l.orderLineNo || l.qaState !== 0) continue;
      const k = `${l.orderNo}#${l.orderLineNo}`;
      agg.set(k, (agg.get(k) ?? 0) + l.qty);
    }
    for (const [k, minus] of agg) {
      const [orderNo, lineNoStr] = k.split('#');
      const od = await store.get<{ lines: Array<Record<string, unknown> & { lineNo: number; completedQty?: number }>; version: string; _history?: unknown[] }>(
        KIND_ORDER, orderNo!);
      if (!od) continue;
      const next = String(Number(od.doc.version) + 1);
      const up = await store.patch<typeof od.doc>(KIND_ORDER, orderNo!, od.doc.version, (d) => ({
        ...d,
        lines: d.lines.map((x) => (x.lineNo === Number(lineNoStr)
          ? { ...x, completedQty: Math.max(0, (x.completedQty ?? 0) - minus) }
          : x)),
        version: next,
        _history: [...(d._history ?? []), {
          at: new Date().toISOString(), action: 'productionReportCancel',
          by: currentTenantId(), lineNo: Number(lineNoStr), qty: -minus, reportNo,
        }],
      }));
      if (up) orderReverts.push({ orderNo, lineNo: Number(lineNoStr), completedQty: up.lines.find((x) => x.lineNo === Number(lineNoStr))!.completedQty });
    }

    const nextVersion = String(Number(cur.doc.version) + 1);
    const updated = await store.patch<ProductionReportDoc>(KIND_PRODUCTION_REPORT, reportNo, cur.doc.version, (d) => ({
      ...d, status: 'cancelled', version: nextVersion,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'cancel', by: currentTenantId(),
        from: 'confirmed', to: 'cancelled',
      }],
    }));
      if (!updated) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return { reportNo, status: 'cancelled', version: Number(nextVersion), reverted, orderReverts };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if ((e as { code?: string }).code === 'RECORD_ALREADY_EXISTS') {
        throw pageFail('VERSION_CONFLICT', '报工单已被并发取消，请刷新后重试', 409);
      }
      throw e;
    } finally {
      client.release();
    }
  });

  routes.set('GET production/reports/{}', async (input) => {
    const reportNo = need(paramsOf(input)['0'], 'reportNo');
    const store = storeOf();
    const cur = await store.get<ProductionReportDoc>(KIND_PRODUCTION_REPORT, reportNo);
    if (!cur) throw pageFail('NOT_FOUND', `报工单 ${reportNo} 不存在`, 404);
    return { item: cur.doc };
  });

  return routes;
}

/** 与 inventory.page.ts 的 movementSign 同源规则（此处内联，避免跨模块 import 造成循环依赖） */
function resolveSign(i: {
  sameOperation: boolean; sameDepartment: boolean; conversionWorkshop: boolean;
  jobType: string; qaState: number; hasSourcePosition: boolean;
}): number {
  if (i.sameOperation) {
    if (i.jobType === '00') return i.qaState === 2 ? -1 : 1; // 成型：合格 +1 / 报废 -1
    return 0;                                                // 非成型同工序
  }
  if (i.conversionWorkshop) return 0;                        // 转制车间不计
  if (i.qaState === 2) {
    if (i.hasSourcePosition) return 0;                       // 内部报废
    return -1;                                               // 外协报废
  }
  return -1;                                                 // 跨工序流转消耗
}
