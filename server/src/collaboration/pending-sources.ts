/**
 * pending-sources.ts —— 协同前置门：messageCenter 四段前置 SQL（B02 · Q2 T2）
 *
 * 为什么单独成模块：messageCenter 的四段 SQL 是「真实悬单」的唯一口径源。
 * 协同任务创建前置门与悬单任务批次都复用同一模块，避免两处 SQL 各自漂移、
 * 计数对不上（B02 卡面步骤 1 / 步骤 2）。
 *
 * 四段口径（与原 message-center.page.ts 逐字一致）：
 *   1) qc-diff     报工数量差异待核：khddPmDetails 按 prjNo 计划量 > produceFinishDetails 实报量
 *   2) wh-task     仓储单据待办：入库单 clrkdml 行数 + 出库单（ckdh#ckbmdm）去重组数
 *   3) cash-audit  收付款待审核：hkhl auditState='00' 的笔数
 *   4) req-pending 物料需求待批：新库 material_requisition status='pending' 的申请单数
 *
 * 三层导出：
 *   · queryPendingSegmentCounts —— 四段计数（messageCenter 与前置门共用）
 *   · listPendingSourceItems    —— 枚举真实悬单来源（每项带 sourceKind/sourceId/sourceVersion）
 *   · assertSourcePrecondition  —— 创建端点内嵌前置门（不满足 400 且不落任务）
 */
import type { Pool } from 'pg';
import { pageFail } from '../page/page-support.js';
import type { Queryable } from '../db/json-store.js';

export type PendingSegmentId = 'qc-diff' | 'wh-task' | 'cash-audit' | 'req-pending';

export interface PendingSegmentDef {
  id: PendingSegmentId;
  domain: string;
  title: string;
  unit: string;
  tone: 'warn' | 'wait' | 'info';
  href: string;
  detail: string;
  /** 悬单任务默认发起/承接岗位（岗位自由文本，岗位任命待业务定，见 Q0 D-70/D-62）。 */
  fromRole: string;
  toRole: string;
  /** 该段悬单落在哪些来源（单据类型）；material_requisition 为正式表，其余为 records_data kind。 */
  sourceKinds: string[];
}

export const PENDING_SEGMENTS: PendingSegmentDef[] = [
  {
    id: 'qc-diff', domain: '生产', title: '报工数量差异待核', unit: '个项目',
    tone: 'warn', href: '#/page/correction-journey', detail: '计划量大于实报量的排产项目，需现场核对',
    fromRole: '计划岗', toRole: '车间主任',
    sourceKinds: ['legacy.full.khddPmDetails'],
  },
  {
    id: 'wh-task', domain: '仓储', title: '仓储单据待办', unit: '张',
    tone: 'wait', href: '#/page/warehouse-task-route', detail: '入库单 + 出库单（按单号+部门去重）',
    fromRole: '仓储岗', toRole: '仓储复核岗',
    sourceKinds: ['legacy.full.clrkdml', 'legacy.full.clckdnr'],
  },
  {
    id: 'cash-audit', domain: '资金', title: '收付款待审核', unit: '笔',
    tone: 'wait', href: '#/page/finance-task-route', detail: '货款回款流水未审核（原码 00）',
    fromRole: '出纳岗', toRole: '财务复核岗',
    sourceKinds: ['legacy.full.hkhl'],
  },
  {
    id: 'req-pending', domain: '物料', title: '物料需求待批', unit: '张',
    tone: 'info', href: '#/page/material-requisition', detail: '新库物料需求申请 pending 状态',
    fromRole: '计划岗', toRole: '物料审批岗',
    sourceKinds: ['material_requisition'],
  },
];

export const PENDING_SEGMENT_IDS = PENDING_SEGMENTS.map((s) => s.id);

/** 受前置门约束的来源种类（按来源类型检查；其它类型保持 B01 通用来源语义，不受影响）。 */
export const PRECONDITION_SOURCE_KINDS = [
  'legacy.full.khddPmDetails',
  'legacy.full.clrkdml',
  'legacy.full.clckdnr',
  'legacy.full.hkhl',
  'material_requisition',
] as const;

const SEGMENT_BY_SOURCE_KIND: Record<string, PendingSegmentId> = {
  'legacy.full.khddPmDetails': 'qc-diff',
  'legacy.full.clrkdml': 'wh-task',
  'legacy.full.clckdnr': 'wh-task',
  'legacy.full.hkhl': 'cash-audit',
  material_requisition: 'req-pending',
};

export function segmentById(id: string): PendingSegmentDef | undefined {
  return PENDING_SEGMENTS.find((s) => s.id === id);
}

/** 四段计数（SQL 与原 message-center.page.ts 逐字一致）。 */
export async function queryPendingSegmentCounts(
  db: Queryable,
  tenantId: string,
): Promise<Record<PendingSegmentId, number>> {
  const [diff, wh, cash, req] = await Promise.all([
    // 1) 报工差异项目数：计划量 > 实报量
    db.query<{ c: string }>(
      `with plan as (
         select coalesce(doc->>'prjNo','') prj,
                coalesce(sum(nullif(doc->>'ypczl','')::numeric),0) planw
           from records_data
          where tenant_id=$1 and kind='legacy.full.khddPmDetails'
            and btrim(coalesce(doc->>'prjNo','')) <> ''
          group by 1),
       done as (
         select coalesce(doc->>'prjNo','') prj,
                coalesce(sum(nullif(doc->>'weight','')::numeric),0) actualw
           from records_data
          where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
            and btrim(coalesce(doc->>'prjNo','')) <> ''
          group by 1)
       select count(*)::text c from plan
         left join done on done.prj = plan.prj
        where plan.planw > coalesce(done.actualw, 0)`, [tenantId]),
    // 2) 仓储待办：入库单 + 出库单（按单号+部门去重）
    db.query<{ c: string }>(
      `select (
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.clrkdml')
       + (select count(distinct (coalesce(doc->>'ckdh','') || '#' || coalesce(doc->>'ckbmdm','')))
            from records_data where tenant_id=$1 and kind='legacy.full.clckdnr')
       )::text c`, [tenantId]),
    // 3) 收付款待审核：hkhl 原码 00
    db.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl'
          and coalesce(doc->>'auditState','') = '00'`, [tenantId]),
    // 4) 物料需求待批：新库 material_requisition
    db.query<{ c: string }>(
      `select count(*)::text c from material_requisition
        where tenant_id=$1 and status = 'pending'`, [tenantId]),
  ]);
  return {
    'qc-diff': Number(diff.rows[0]?.c ?? 0),
    'wh-task': Number(wh.rows[0]?.c ?? 0),
    'cash-audit': Number(cash.rows[0]?.c ?? 0),
    'req-pending': Number(req.rows[0]?.c ?? 0),
  };
}

export interface PendingSourceItem {
  segment: PendingSegmentId;
  sourceKind: string;
  sourceId: string;
  sourceVersion: string;
  /** 人读单据标识（项目号 / 单据键 / 出库组 / 申请单号）。 */
  label: string;
  title: string;
  note: string;
  fromRole: string;
  toRole: string;
}

/** 枚举真实悬单来源（每项对应一条来源单据，计数与 queryPendingSegmentCounts 同口径）。 */
export async function listPendingSourceItems(
  pool: Pool,
  tenantId: string,
  segments: PendingSegmentId[] = PENDING_SEGMENT_IDS,
): Promise<PendingSourceItem[]> {
  const out: PendingSourceItem[] = [];
  const want = new Set(segments);

  if (want.has('qc-diff')) {
    const def = segmentById('qc-diff')!;
    const r = await pool.query<{
      prj: string; planw: string; actualw: string; key: string; ver: string;
    }>(
      `with plan as (
         select coalesce(doc->>'prjNo','') prj,
                coalesce(sum(nullif(doc->>'ypczl','')::numeric),0) planw,
                min(key) rep_key
           from records_data
          where tenant_id=$1 and kind='legacy.full.khddPmDetails'
            and btrim(coalesce(doc->>'prjNo','')) <> ''
          group by 1),
       done as (
         select coalesce(doc->>'prjNo','') prj,
                coalesce(sum(nullif(doc->>'weight','')::numeric),0) actualw
           from records_data
          where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
            and btrim(coalesce(doc->>'prjNo','')) <> ''
          group by 1)
       select plan.prj, plan.planw::text planw, coalesce(done.actualw,0)::text actualw,
              r.key, coalesce(nullif(r.doc->>'version',''), r.version::text, '1') ver
         from plan
         left join done on done.prj = plan.prj
         join records_data r
           on r.tenant_id=$1 and r.kind='legacy.full.khddPmDetails' and r.key=plan.rep_key
        where plan.planw > coalesce(done.actualw, 0)
        order by plan.prj`, [tenantId]);
    for (const row of r.rows) {
      const diff = Number(row.planw) - Number(row.actualw);
      out.push({
        segment: 'qc-diff',
        sourceKind: 'legacy.full.khddPmDetails',
        sourceId: row.key,
        sourceVersion: String(row.ver),
        label: row.prj,
        title: `报工数量差异待核 · 项目 ${row.prj}`,
        note: `计划量 ${row.planw}，实报量 ${row.actualw}，差额 ${diff}；来源 khddPmDetails 代表行 ${row.key}`,
        fromRole: def.fromRole, toRole: def.toRole,
      });
    }
  }

  if (want.has('wh-task')) {
    const def = segmentById('wh-task')!;
    const inbound = await pool.query<{ key: string; ver: string }>(
      `select key, coalesce(nullif(doc->>'version',''), version::text, '1') ver
         from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdml'
        order by key`, [tenantId]);
    for (const row of inbound.rows) {
      out.push({
        segment: 'wh-task',
        sourceKind: 'legacy.full.clrkdml',
        sourceId: row.key,
        sourceVersion: String(row.ver),
        label: row.key,
        title: `仓储入库单待办 · ${row.key}`,
        note: `入库单 ${row.key} 未办结，来源 legacy.full.clrkdml`,
        fromRole: def.fromRole, toRole: def.toRole,
      });
    }
    const outbound = await pool.query<{ grp: string; key: string; ver: string }>(
      `select distinct on (grp) grp, key, ver from (
         select key, coalesce(nullif(doc->>'version',''), version::text, '1') ver,
                coalesce(doc->>'ckdh','') || '#' || coalesce(doc->>'ckbmdm','') grp
           from records_data
          where tenant_id=$1 and kind='legacy.full.clckdnr'
       ) t
       order by grp, key`, [tenantId]);
    for (const row of outbound.rows) {
      out.push({
        segment: 'wh-task',
        sourceKind: 'legacy.full.clckdnr',
        sourceId: row.key,
        sourceVersion: String(row.ver),
        label: row.grp,
        title: `仓储出库单待办 · ${row.grp}`,
        note: `出库单（单号#部门）${row.grp} 未办结，来源 legacy.full.clckdnr 代表行 ${row.key}`,
        fromRole: def.fromRole, toRole: def.toRole,
      });
    }
  }

  if (want.has('cash-audit')) {
    const def = segmentById('cash-audit')!;
    const r = await pool.query<{ key: string; ver: string }>(
      `select key, coalesce(nullif(doc->>'version',''), version::text, '1') ver
         from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl'
          and coalesce(doc->>'auditState','') = '00'
        order by key`, [tenantId]);
    for (const row of r.rows) {
      out.push({
        segment: 'cash-audit',
        sourceKind: 'legacy.full.hkhl',
        sourceId: row.key,
        sourceVersion: String(row.ver),
        label: row.key,
        title: `收付款待审核 · 流水 ${row.key}`,
        note: `货款回款流水 ${row.key} 未审核（原码 00），来源 legacy.full.hkhl`,
        fromRole: def.fromRole, toRole: def.toRole,
      });
    }
  }

  if (want.has('req-pending')) {
    const def = segmentById('req-pending')!;
    const r = await pool.query<{ id: string; requisition_no: string; rv: string }>(
      `select id::text id, coalesce(requisition_no,'') requisition_no, coalesce(row_version::text,'1') rv
         from material_requisition
        where tenant_id=$1 and status='pending'
        order by requisition_no, id`, [tenantId]);
    for (const row of r.rows) {
      out.push({
        segment: 'req-pending',
        sourceKind: 'material_requisition',
        sourceId: row.id,
        sourceVersion: String(row.rv),
        label: row.requisition_no || row.id,
        title: `物料需求待批 · ${row.requisition_no || row.id}`,
        note: `物料需求申请 ${row.requisition_no || row.id} 状态 pending，来源 material_requisition ${row.id}`,
        fromRole: def.fromRole, toRole: def.toRole,
      });
    }
  }

  return out;
}

/**
 * 创建端点内嵌前置门：按来源类型检查前置是否满足。
 * 不满足一律抛 400（PRECONDITION_NOT_MET / SOURCE_NOT_FOUND），调用方事务回滚、不落任务。
 * 未登记在 PRECONDITION_SOURCE_KINDS 的来源类型不拦截（保持 B01 通用来源语义）。
 */
export async function assertSourcePrecondition(
  db: Queryable,
  tenantId: string,
  sourceKind: string,
  sourceId: string,
): Promise<void> {
  if (!(PRECONDITION_SOURCE_KINDS as readonly string[]).includes(sourceKind)) return;

  if (sourceKind === 'legacy.full.khddPmDetails') {
    const r = await db.query<{ prj: string; planw: string; actualw: string }>(
      `with src as (
         select coalesce(doc->>'prjNo','') prj
           from records_data
          where tenant_id=$1 and kind='legacy.full.khddPmDetails' and key=$2
       ),
       plan as (
         select coalesce(sum(nullif(doc->>'ypczl','')::numeric),0) planw
           from records_data
          where tenant_id=$1 and kind='legacy.full.khddPmDetails'
            and btrim(coalesce(doc->>'prjNo','')) <> ''
            and coalesce(doc->>'prjNo','') = (select prj from src)
       ),
       done as (
         select coalesce(sum(nullif(doc->>'weight','')::numeric),0) actualw
           from records_data
          where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
            and btrim(coalesce(doc->>'prjNo','')) <> ''
            and coalesce(doc->>'prjNo','') = (select prj from src)
       )
       select (select prj from src) prj,
              (select planw from plan)::text planw,
              (select actualw from done)::text actualw`,
      [tenantId, sourceId]);
    const row = r.rows[0];
    if (!row) {
      throw pageFail('SOURCE_NOT_FOUND', `来源单据不存在：${sourceKind}/${sourceId}`, 400);
    }
    if (!row.prj || !(Number(row.planw) > Number(row.actualw))) {
      throw pageFail(
        'PRECONDITION_NOT_MET',
        `项目 ${row.prj || '(空项目号)'} 不满足报工数量差异前置（计划量 ${row.planw} 未大于实报量 ${row.actualw}），不产生协同任务`,
        400,
      );
    }
    return;
  }

  if (sourceKind === 'legacy.full.clrkdml') {
    const r = await db.query<{ k: string }>(
      `select key k from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdml' and key=$2`,
      [tenantId, sourceId]);
    if (!r.rows[0]) {
      throw pageFail(
        'PRECONDITION_NOT_MET',
        `入库单 ${sourceId} 不在仓储待办范围内，不产生协同任务`,
        400,
      );
    }
    return;
  }

  if (sourceKind === 'legacy.full.clckdnr') {
    const r = await db.query<{ k: string }>(
      `select r.key k
         from records_data r
        where r.tenant_id=$1 and r.kind='legacy.full.clckdnr' and r.key=$2
          and exists (
            select 1 from records_data x
             where x.tenant_id=$1 and x.kind='legacy.full.clckdnr'
               and coalesce(x.doc->>'ckdh','') = coalesce(r.doc->>'ckdh','')
               and coalesce(x.doc->>'ckbmdm','') = coalesce(r.doc->>'ckbmdm','')
          )`,
      [tenantId, sourceId]);
    if (!r.rows[0]) {
      throw pageFail(
        'PRECONDITION_NOT_MET',
        `出库单行 ${sourceId} 不在仓储待办范围内，不产生协同任务`,
        400,
      );
    }
    return;
  }

  if (sourceKind === 'legacy.full.hkhl') {
    const r = await db.query<{ a: string }>(
      `select coalesce(doc->>'auditState','') a from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl' and key=$2`,
      [tenantId, sourceId]);
    const row = r.rows[0];
    if (!row) {
      throw pageFail('SOURCE_NOT_FOUND', `来源单据不存在：${sourceKind}/${sourceId}`, 400);
    }
    if (row.a !== '00') {
      throw pageFail(
        'PRECONDITION_NOT_MET',
        `流水 ${sourceId} 审核状态为 ${row.a || '(空)'}，不在待审核（原码 00）范围，不产生协同任务`,
        400,
      );
    }
    return;
  }

  // material_requisition：只有 pending 的申请单才是真实悬单
  const r = await db.query<{ status: string }>(
    `select coalesce(status,'') status from material_requisition
      where tenant_id=$1 and id::text=$2`,
    [tenantId, sourceId]);
  const row = r.rows[0];
  if (!row) {
    throw pageFail('SOURCE_NOT_FOUND', `来源单据不存在：${sourceKind}/${sourceId}`, 400);
  }
  if (row.status !== 'pending') {
    throw pageFail(
      'PRECONDITION_NOT_MET',
      `物料需求申请 ${sourceId} 状态为 ${row.status || '(空)'}，不在待批（pending）范围，不产生协同任务`,
      400,
    );
  }
}

export function pendingSegmentOfSourceKind(sourceKind: string): PendingSegmentId | undefined {
  return SEGMENT_BY_SOURCE_KIND[sourceKind];
}
