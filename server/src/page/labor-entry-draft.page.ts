/**
 * labor-entry-draft.page.ts —— 工时录入草稿（写通道，2026-12-10）
 *
 * 为什么单独一张表：`labor_entry` / `labor_entry_data` 是 911 的 core+data 拆分表，各 455,534 行，
 * 写一条要双表同 id/created_at，且 report_id 必须指向真实 production_report、employee_id 必须指向 employee；
 * 页面表单目前只有「张师傅 / SC-2026-026」这类示意值，直接写生产表会污染 45 万行业务数据。
 * 所以先把录入内容落草稿表（文本字段，不强制外键），确认真实报工单与员工后再由受控命令转入。
 *
 * 端点：
 *   POST labor-entry/draft   —— 保存一条工时草稿
 *   GET  labor-entry/drafts  —— 最近的草稿（按日期倒序）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface DraftRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const LABOR_DRAFT_PAGES: DraftRouteDef[] = [
  { path: 'labor-entry/draft', method: 'POST', kind: 'command' },
  { path: 'labor-entry/drafts', method: 'GET', kind: 'query' },
];

export function createLaborDraftHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('POST labor-entry/draft', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const employeeName = (str(body.employeeName) ?? '').trim();
    const recorderName = (str(body.recorderName) ?? '').trim();
    const workOrderNo = (str(body.workOrderNo) ?? '').trim();
    const processCode = (str(body.processCode) ?? '').trim();
    const workDate = (str(body.workDate) ?? '').trim();
    const note = str(body.note) ?? '';
    const hours = Number(str(body.hours) ?? NaN);

    if (!employeeName || employeeName.length > 64) throw pageFail('INVALID_ACTION', '作业人员必填（≤64 字）', 400);
    if (!recorderName || recorderName.length > 64) throw pageFail('INVALID_ACTION', '代录人员必填（≤64 字）', 400);
    if (!workOrderNo || workOrderNo.length > 64) throw pageFail('INVALID_ACTION', '生产单号必填（≤64 字）', 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) throw pageFail('INVALID_ACTION', `业务日期格式应为 YYYY-MM-DD（收到「${workDate}」）`, 400);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24) throw pageFail('INVALID_ACTION', '工时须在 0~24 小时之间', 400);

    const r = await pool.query<{ id: string }>(
      `insert into labor_entry_draft
         (tenant_id, employee_name, recorder_name, work_order_no, process_code, work_date, hours, note, created_by)
       values ($1,$2,$3,$4,$5,$6::date,$7,$8,$9)
       returning id`,
      [currentTenantId(), employeeName, recorderName, workOrderNo, processCode || null, workDate, hours, note || null, recorderName]);
    return {
      id: r.rows[0]?.id ?? '',
      status: 'draft',
      note: '已保存为工时草稿（labor_entry_draft）；它不生成报工记录、不计算工资，也不写入 labor_entry 生产表。',
    };
  });

  routes.set('GET labor-entry/drafts', async (input) => {
    const { query } = asPageInput(input);
    const limit = Math.min(100, num(query?.limit, 20));
    const r = await pool.query(
      `select id, employee_name, recorder_name, work_order_no, process_code,
              to_char(work_date,'YYYY-MM-DD') work_date, hours, note, status, created_at
         from labor_entry_draft
        where tenant_id=$1 and status <> 'void'
        order by work_date desc, created_at desc
        limit $2`, [currentTenantId(), limit]);
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from labor_entry_draft where tenant_id=$1 and status <> 'void'`,
      [currentTenantId()]);
    return {
      items: r.rows.map((x: any) => ({
        id: x.id,
        employeeName: x.employee_name,
        recorderName: x.recorder_name,
        workOrderNo: x.work_order_no,
        processCode: x.process_code ?? '',
        workDate: x.work_date,
        hours: Number(x.hours ?? 0),
        note: x.note ?? '',
        status: x.status,
        createdAt: x.created_at instanceof Date ? x.created_at.toISOString() : String(x.created_at ?? ''),
      })),
      total: Number(total.rows[0]?.c ?? 0),
      note: '草稿表：labor_entry_draft。它不写 labor_entry / labor_entry_data（那两张是 45 万行业务表，需真实 report_id/employee_id 才能写）。',
    };
  });

  return routes;
}
