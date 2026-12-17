/**
 * views.ts —— 四词边界与 5 个派生视图（B03 · Q3）
 *
 * 四词是同一实体的四种视图，只有一个本体：协同任务（records_data kind=collaborationTask）。
 *   待办 = 任务在「承接人视角」的投影（还没做完的那批）
 *   交接 = 任务在「跨域移转瞬间」的事件（from 岗→to 岗，写 collaboration_event）
 *   消息 = 任务的通知影子（只提醒、不承载状态）
 *   会话 = 任务的讨论附件（conversation.taskId=任务 id，不独立成域）
 *
 * 七条硬规则（Q3 §4，从 71 卡归纳固化；任何消息/会话端点不得写任务状态）：
 *   1. 状态只写一处：任务状态唯一写入口 = PATCH page/collaboration/tasks/{}（带幂等/版本/回执）；
 *      待办/交接/消息/会话全部只读或只发。
 *   2. 消息 ≠ 办理：通知发送≠送达≠已读≠已办；消息/会话端点不得写任务状态。
 *   3. 交接 ≠ 终态：交接=事件可多次；终态=done 不可改，重开=新任务。
 *   4. 待办 ≠ 新表：待办=任务视图（WHERE 承接人+状态）；messageCenter 四段 SQL 为无任务期兜底聚合，
 *      任务落地后被任务视图替代、不与任务表并行扩字段。
 *   5. 会话 ≠ 回执：会话/IM 讨论内容不进证据链；证据=command_receipt（幂等+digest+actor）+状态事件。
 *   6. 三套消息载体不承载任务状态：business_notice / im_archive_message / conversation
 *      各自只服务通知/归档/讨论，不存协同状态字段。
 *   7. 聚合计数口径可复核：messageCenter 四段 SQL 是待办兜底的唯一真源（pending-sources.ts），
 *      页面不得用本地合成数替代。
 *
 * 5 个派生视图（只查询，不建表；全部只读，不写任何表）：
 *   · my-todo            我的待办      WHERE (承接人=我 OR 岗位匹配) AND status≠done
 *   · in-flight          全部交接中    WHERE status IN (pending,in_progress) AND 跨域 sourceKind
 *   · reminder-summary   待办提醒汇总  任务层（任务本体视图）∪ 兜底层（messageCenter 四段 SQL）
 *   · task-discussion    任务讨论      conversation.taskId = 任务 id 的消息流（非回执）
 *   · overdue            超期清单      WHERE dueAt < now AND status≠done（只对有 dueAt 的算）
 *
 * 本模块不引用当前请求上下文（租户由调用方显式传入），便于单测直接验证查询口径。
 */
import type { Pool } from 'pg';
import { pageFail, str } from '../page/page-support.js';
import type { Queryable } from '../db/json-store.js';
import {
  KIND_COLLABORATION,
  projectCollaborationTask,
} from './task-ontology.js';
import {
  PENDING_SEGMENTS,
  pendingSegmentOfSourceKind,
  queryPendingSegmentCounts,
  segmentById,
} from './pending-sources.js';
import { KIND_CONVERSATION, KIND_CONVERSATION_MESSAGE } from '../page/conversations.page.js';

type Json = Record<string, unknown>;

/** 七条硬规则原文（模块注释与单测共用同一份，防止文档/代码漂移）。 */
export const FOUR_WORD_RULES = [
  '状态只写一处：任务状态唯一写入口 = PATCH page/collaboration/tasks/{}（带幂等/版本/回执）；待办/交接/消息/会话全部只读或只发。',
  '消息 ≠ 办理：通知发送≠送达≠已读≠已办；消息/会话端点不得写任务状态。',
  '交接 ≠ 终态：交接=事件可多次；终态=done 不可改，重开=新任务。',
  '待办 ≠ 新表：待办=任务视图（WHERE 承接人+状态）；messageCenter 四段 SQL 为无任务期兜底聚合，任务落地后被任务视图替代、不与任务表并行扩字段。',
  '会话 ≠ 回执：会话/IM 讨论内容不进证据链；证据=command_receipt（幂等+digest+actor）+状态事件。',
  '三套消息载体不承载任务状态：business_notice / im_archive_message / conversation 各自只服务通知/归档/讨论，不存协同状态字段。',
  '聚合计数口径可复核：messageCenter 四段 SQL 是待办兜底的唯一真源，页面不得用本地合成数替代。',
] as const;

/** 任务状态的唯一写入口（HTTP 路由标识，供单测/证据对照）。 */
export const TASK_STATUS_WRITERS = ['PATCH page/collaboration/tasks/{}'] as const;
/** 消息/会话类端点（只读或只发，不得写任务状态）。 */
export const MESSAGE_CONVERSATION_ROUTES = [
  'GET conversations',
  'GET conversations/{}/messages',
  'POST conversations/{}/messages',
  'GET page/messageCenter',
] as const;

export const DERIVED_VIEW_IDS = [
  'my-todo',
  'in-flight',
  'reminder-summary',
  'task-discussion',
  'overdue',
] as const;
export type DerivedViewId = (typeof DERIVED_VIEW_IDS)[number];

export interface DerivedViewDef {
  id: DerivedViewId;
  name: string;
  definition: string;
  consumers: string[];
}

export const DERIVED_VIEW_DEFS: DerivedViewDef[] = [
  {
    id: 'my-todo', name: '我的待办',
    definition: 'WHERE (toEmployeeId=我 OR 岗位匹配) AND status≠done；岗位匹配=本人有效任职岗位名等于 toRole 且尚未被他人认领',
    consumers: ['N01 我的工作', 'N66 跨岗协同'],
  },
  {
    id: 'in-flight', name: '全部交接中',
    definition: 'WHERE status IN (pending,in_progress) AND 跨域 sourceKind（sourceKind 非空且 fromRole≠toRole）',
    consumers: ['N66 跨岗协同'],
  },
  {
    id: 'reminder-summary', name: '待办提醒汇总',
    definition: '任务层=任务本体视图（status≠done）；兜底层=messageCenter 四段 SQL；两层同列不合并不去重',
    consumers: ['N67 任务消息'],
  },
  {
    id: 'task-discussion', name: '任务讨论',
    definition: 'conversation.taskId = 任务 id 的消息流（会话是任务的讨论附件，不产生回执、不写任务状态）',
    consumers: ['collaboration-conversation-workspace'],
  },
  {
    id: 'overdue', name: '超期清单',
    definition: 'WHERE dueAt<now() AND status≠done（只对有 dueAt 的任务计算，无到期日不计入逾期）',
    consumers: ['风险/看板类页面'],
  },
];

const MAX_LIMIT = 200;

function clampLimit(raw: unknown, def = 50): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

function clampOffset(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/** 任务投影 + 来源单据去向（悬单四段映射到各自来源页；其它来源不给链接）。 */
export function decorateTask(key: string, doc: Json): Json {
  const base = projectCollaborationTask(key, doc);
  const sourceKind = base.sourceKind ? String(base.sourceKind) : '';
  const seg = sourceKind ? pendingSegmentOfSourceKind(sourceKind) : undefined;
  const def = seg ? segmentById(seg) : undefined;
  return {
    ...base,
    segment: seg ?? null,
    sourceTitle: def?.title ?? null,
    sourceHref: def?.href ?? null,
  };
}

export interface SourceCountEntry {
  key: 'dispatch' | 'collaboration' | 'approval';
  label: string;
  count: number;
  href: string;
}

export interface MyTodoView {
  view: 'my-todo';
  asOf: string;
  employee: { id: string; code: string; name: string } | null;
  positions: string[];
  items: Json[];
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
  byStatus: { pending: number; in_progress: number; blocked: number };
  sourceCounts: { dispatch: number; collaboration: number; approval: number };
  sources: SourceCountEntry[];
  rule: string;
  note: string;
}

/**
 * 我的待办（Q3 §5）：WHERE (toEmployeeId=我 OR 岗位匹配) AND status≠done。
 * 岗位匹配口径（不按角色族猜，避免把同族岗位的活算到本人头上）：
 *   · 定向给我（toEmployeeId=我）→ 归我；
 *   · 岗位池（toEmployeeId 空）且我已认领（claimedBy=我）→ 归我；
 *   · 岗位池且尚未被认领（claimedBy 空）且 toRole = 本人任一有效任职岗位名 → 岗位匹配可见；
 *   · 岗位池已被他人认领 → 不再属于本岗位池成员（认领即归属认领人）。
 */
export async function getMyTodoView(
  pool: Pool,
  tenantId: string,
  opts: { employeeId?: string; employeeCode?: string; now?: Date; limit?: number; offset?: number },
): Promise<MyTodoView> {
  const now = opts.now ?? new Date();
  const asOf = now.toISOString();
  const limit = clampLimit(opts.limit);
  const offset = clampOffset(opts.offset);
  const employeeId = str(opts.employeeId)?.trim() ?? '';
  const employeeCode = str(opts.employeeCode)?.trim() ?? '';
  if (!employeeId && !employeeCode) {
    throw pageFail('MISSING_FIELD', '缺少参数 employeeId 或 employeeCode', 400);
  }

  const empRes = await pool.query<{ id: string; code: string | null; name: string | null }>(
    `select e.id::text id, e.code, e.name
       from employee e
      where e.tenant_id = $1
        and (($2 <> '' and e.id::text = $2) or ($3 <> '' and e.code = $3))
      limit 1`,
    [tenantId, employeeId, employeeCode],
  );
  const emp = empRes.rows[0];
  if (!emp) {
    throw pageFail('EMPLOYEE_NOT_FOUND', `员工不存在：${employeeId || employeeCode}`, 404);
  }

  const posRes = await pool.query<{ name: string }>(
    `select distinct p.name
       from employment_assignment a
       join position p on p.id = a.position_id
      where a.tenant_id = $1 and a.employee_id = $2::uuid
        and (a.valid_to is null or a.valid_to >= current_date)
        and p.name <> ''`,
    [tenantId, emp.id],
  );
  const positions = posRes.rows.map((r) => String(r.name)).sort();

  const whereSql = `
    tenant_id = $1 and kind = $2
    and coalesce(doc->>'status','pending') <> 'done'
    and (
      doc->>'toEmployeeId' = $3
      or (coalesce(doc->>'toEmployeeId','') = '' and doc->>'claimedBy' = $3)
      or (
        coalesce(doc->>'toEmployeeId','') = ''
        and coalesce(doc->>'claimedBy','') = ''
        and doc->>'toRole' = any($4::text[])
      )
    )`;
  const baseArgs: unknown[] = [tenantId, KIND_COLLABORATION, emp.id, positions];

  const [rows, totalR, statusR, dispatchR, approvalR] = await Promise.all([
    pool.query<{ key: string; doc: Json }>(
      `select key, doc from records_data
        where ${whereSql}
        order by (coalesce(doc->>'dueAt','') = ''), doc->>'dueAt' asc, updated_at desc, key asc
        limit $5 offset $6`,
      [...baseArgs, limit, offset],
    ),
    pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, baseArgs),
    pool.query<{ s: string; c: string }>(
      `select coalesce(doc->>'status','pending') s, count(*)::text c
         from records_data where ${whereSql} group by 1`,
      baseArgs,
    ),
    countDispatchTodos(pool, tenantId, emp.id),
    countPendingApprovals(pool, tenantId, emp.code ?? ''),
  ]);

  const byStatus = { pending: 0, in_progress: 0, blocked: 0 };
  for (const row of statusR.rows) {
    if (row.s in byStatus) byStatus[row.s as keyof typeof byStatus] = Number(row.c);
  }
  const total = Number(totalR.rows[0]?.c ?? 0);
  const items = rows.rows.map((r) => decorateTask(r.key, r.doc));
  const sourceCounts = {
    dispatch: dispatchR,
    collaboration: total,
    approval: approvalR,
  };
  const sources: SourceCountEntry[] = [
    { key: 'dispatch', label: '派工单', count: sourceCounts.dispatch, href: '#/page/dispatch-read' },
    { key: 'collaboration', label: '协同任务', count: sourceCounts.collaboration, href: '#/page/collaboration' },
    { key: 'approval', label: '待审批', count: sourceCounts.approval, href: '#/page/approval-center' },
  ];

  return {
    view: 'my-todo',
    asOf,
    employee: { id: emp.id, code: emp.code ?? '', name: emp.name ?? '' },
    positions,
    items,
    total,
    limit,
    offset,
    truncated: offset + items.length < total,
    byStatus,
    sourceCounts,
    sources,
    rule: FOUR_WORD_RULES[3],
    note: '待办=任务本体视图（不建待办表）；派工/协同/审批三类来源计数分别来自 dispatch_item、本视图、approval_step（真表）。',
  };
}

async function countDispatchTodos(db: Queryable, tenantId: string, employeeId: string): Promise<number> {
  const r = await db.query<{ c: string }>(
    `select count(*)::text c from dispatch_item
      where tenant_id = $1 and assignee_employee_id = $2::uuid
        and status in ('pending','accepted')`,
    [tenantId, employeeId],
  );
  return Number(r.rows[0]?.c ?? 0);
}

async function countPendingApprovals(db: Queryable, tenantId: string, employeeCode: string): Promise<number> {
  if (!employeeCode) return 0;
  // approval_step.assignee_id 外键指向 user_account；账号映射口径与 task-ontology 一致：login_name = employee.code
  const r = await db.query<{ c: string }>(
    `select count(*)::text c
       from approval_step s
       join approval_instance i on i.tenant_id = s.tenant_id and i.id = s.instance_id
      where s.tenant_id = $1 and s.decision = 'pending' and i.status = 'pending'
        and s.assignee_id in (
          select u.id from user_account u where u.tenant_id = $1 and u.login_name = $2
        )`,
    [tenantId, employeeCode],
  );
  return Number(r.rows[0]?.c ?? 0);
}

export interface InFlightHandoffsView {
  view: 'in-flight';
  asOf: string;
  items: Json[];
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
  byStatus: { pending: number; in_progress: number };
  byToRole: Array<{ role: string; count: number }>;
  bySourceKind: Array<{ sourceKind: string; count: number }>;
  filters: { sourceKind: string | null; fromRole: string | null; toRole: string | null };
  rule: string;
  note: string;
}

/**
 * 全部交接中（Q3 §5）：WHERE status IN (pending,in_progress) AND 跨域 sourceKind。
 * 跨域口径：sourceKind 非空（必须挂真实来源单据）且 fromRole ≠ toRole（跨岗位移转）。
 * 交接是任务的事件而非终态：同一任务可多次交接（事件层），这里只读当前在途任务视图。
 */
export async function getInFlightHandoffsView(
  pool: Pool,
  tenantId: string,
  opts: {
    sourceKind?: string; fromRole?: string; toRole?: string;
    now?: Date; limit?: number; offset?: number;
  } = {},
): Promise<InFlightHandoffsView> {
  const now = opts.now ?? new Date();
  const limit = clampLimit(opts.limit);
  const offset = clampOffset(opts.offset);
  const sourceKind = str(opts.sourceKind)?.trim() ?? '';
  const fromRole = str(opts.fromRole)?.trim() ?? '';
  const toRole = str(opts.toRole)?.trim() ?? '';

  const where = [
    `tenant_id = $1`,
    `kind = $2`,
    `coalesce(doc->>'status','pending') in ('pending','in_progress')`,
    `coalesce(doc->>'sourceKind','') <> ''`,
    `coalesce(doc->>'fromRole','') <> coalesce(doc->>'toRole','')`,
  ];
  const baseArgs: unknown[] = [tenantId, KIND_COLLABORATION];
  if (sourceKind) { baseArgs.push(sourceKind); where.push(`doc->>'sourceKind' = $${baseArgs.length}`); }
  if (fromRole) { baseArgs.push(fromRole); where.push(`doc->>'fromRole' = $${baseArgs.length}`); }
  if (toRole) { baseArgs.push(toRole); where.push(`doc->>'toRole' = $${baseArgs.length}`); }
  const whereSql = where.join(' and ');

  const [rows, totalR, statusR, roleR, kindR] = await Promise.all([
    pool.query<{ key: string; doc: Json }>(
      `select key, doc from records_data
        where ${whereSql}
        order by (coalesce(doc->>'dueAt','') = ''), doc->>'dueAt' asc, updated_at desc, key asc
        limit $${baseArgs.length + 1} offset $${baseArgs.length + 2}`,
      [...baseArgs, limit, offset],
    ),
    pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, baseArgs),
    pool.query<{ s: string; c: string }>(
      `select coalesce(doc->>'status','pending') s, count(*)::text c
         from records_data where ${whereSql} group by 1`,
      baseArgs,
    ),
    pool.query<{ role: string; c: string }>(
      `select coalesce(doc->>'toRole','') role, count(*)::text c
         from records_data where ${whereSql} group by 1 order by 2 desc, 1`,
      baseArgs,
    ),
    pool.query<{ k: string; c: string }>(
      `select coalesce(doc->>'sourceKind','') k, count(*)::text c
         from records_data where ${whereSql} group by 1 order by 2 desc, 1`,
      baseArgs,
    ),
  ]);

  const byStatus = { pending: 0, in_progress: 0 };
  for (const row of statusR.rows) {
    if (row.s in byStatus) byStatus[row.s as keyof typeof byStatus] = Number(row.c);
  }
  const total = Number(totalR.rows[0]?.c ?? 0);
  const items = rows.rows.map((r) => decorateTask(r.key, r.doc));

  return {
    view: 'in-flight',
    asOf: now.toISOString(),
    items,
    total,
    limit,
    offset,
    truncated: offset + items.length < total,
    byStatus,
    byToRole: roleR.rows.map((r) => ({ role: r.role, count: Number(r.c) })),
    bySourceKind: kindR.rows.map((r) => ({ sourceKind: r.k, count: Number(r.c) })),
    filters: { sourceKind: sourceKind || null, fromRole: fromRole || null, toRole: toRole || null },
    rule: FOUR_WORD_RULES[2],
    note: '只列在途任务（pending/in_progress）且挂跨域来源；交接=任务事件可多次，终态 done 不在此视图。',
  };
}

export interface ReminderSummaryView {
  view: 'reminder-summary';
  asOf: string;
  items: Array<{
    source: 'task' | 'fallback';
    id: string;
    domain: string;
    title: string;
    count: number;
    unit: string;
    href: string;
    detail: string;
    tone?: string;
  }>;
  totals: { tasks: number; fallback: number; sum: number };
  taskLayer: {
    total: number;
    byStatus: { pending: number; in_progress: number; blocked: number };
    byToRole: Array<{ role: string; count: number }>;
    items: Json[];
    truncated: boolean;
  };
  fallbackLayer: {
    total: number;
    counts: Record<string, number>;
    segments: Array<{
      id: string; domain: string; title: string; count: number; unit: string;
      tone: string; href: string; detail: string; sourceKinds: string[];
    }>;
  };
  rules: string[];
  note: string;
}

/**
 * 待办提醒汇总（Q3 §5）：兜底=messageCenter 四段 SQL；任务层=任务视图 ∪ 兜底。
 * 两层是同一批待办的两种视图（悬单批次由四段兜底生成），并入 items 但不做去重相加当总量。
 */
export async function getReminderSummaryView(
  pool: Pool,
  tenantId: string,
  opts: { now?: Date; limit?: number } = {},
): Promise<ReminderSummaryView> {
  const now = opts.now ?? new Date();
  const limit = clampLimit(opts.limit, 20);
  const openWhere = `tenant_id = $1 and kind = $2 and coalesce(doc->>'status','pending') <> 'done'`;
  const args = [tenantId, KIND_COLLABORATION];

  const [counts, openTotalR, statusR, roleR, rows] = await Promise.all([
    queryPendingSegmentCounts(pool, tenantId),
    pool.query<{ c: string }>(`select count(*)::text c from records_data where ${openWhere}`, args),
    pool.query<{ s: string; c: string }>(
      `select coalesce(doc->>'status','pending') s, count(*)::text c
         from records_data where ${openWhere} group by 1`, args),
    pool.query<{ role: string; c: string }>(
      `select coalesce(doc->>'toRole','') role, count(*)::text c
         from records_data where ${openWhere} group by 1 order by 2 desc, 1`, args),
    pool.query<{ key: string; doc: Json }>(
      `select key, doc from records_data where ${openWhere}
        order by (coalesce(doc->>'dueAt','') = ''), doc->>'dueAt' asc, updated_at desc, key asc
        limit $3`, [...args, limit]),
  ]);

  const byStatus = { pending: 0, in_progress: 0, blocked: 0 };
  for (const row of statusR.rows) {
    if (row.s in byStatus) byStatus[row.s as keyof typeof byStatus] = Number(row.c);
  }
  const taskTotal = Number(openTotalR.rows[0]?.c ?? 0);
  const byToRole = roleR.rows.map((r) => ({ role: r.role, count: Number(r.c) }));
  const taskItems = rows.rows.map((r) => decorateTask(r.key, r.doc));

  const segments = PENDING_SEGMENTS.map((def) => ({
    id: def.id, domain: def.domain, title: def.title, count: counts[def.id], unit: def.unit,
    tone: def.tone, href: def.href, detail: def.detail, sourceKinds: def.sourceKinds,
  }));
  const fallbackTotal = segments.reduce((s, x) => s + x.count, 0);

  const taskEntries: ReminderSummaryView['items'] = byToRole.map((g) => ({
    source: 'task',
    id: `task-role-${g.role || 'unassigned'}`,
    domain: '协同任务',
    title: `协同任务待办 · ${g.role || '未指定承接岗位'}`,
    count: g.count,
    unit: '条',
    href: '#/page/collaboration',
    detail: `任务本体视图（承接岗位 ${g.role || '未指定'}，状态≠已完成）；点进跨岗协同按任务办理。`,
    tone: 'info',
  }));
  const fallbackEntries: ReminderSummaryView['items'] = segments.map((s) => ({
    source: 'fallback',
    id: s.id,
    domain: s.domain,
    title: s.title,
    count: s.count,
    unit: s.unit,
    href: s.href,
    detail: s.detail,
    tone: s.tone,
  }));

  return {
    view: 'reminder-summary',
    asOf: now.toISOString(),
    items: [...taskEntries, ...fallbackEntries],
    totals: { tasks: taskTotal, fallback: fallbackTotal, sum: taskTotal + fallbackTotal },
    taskLayer: {
      total: taskTotal,
      byStatus,
      byToRole,
      items: taskItems,
      truncated: taskItems.length < taskTotal,
    },
    fallbackLayer: { total: fallbackTotal, counts, segments },
    rules: [FOUR_WORD_RULES[1], FOUR_WORD_RULES[6]],
    note: '任务层=任务本体视图（status≠done）；兜底层=messageCenter 四段 SQL（pending-sources.ts，唯一真源）。'
      + '两层是同一批悬单的两种视图（悬单批次由四段兜底生成），不相加当作去重后的待办总量。',
  };
}

export interface TaskDiscussionView {
  view: 'task-discussion';
  asOf: string;
  taskId: string;
  task: Json | null;
  taskStatus: string | null;
  conversations: Array<{
    id: string; title: string; participantCount: number; lastMessageAt: string;
    unreadCount: number; taskId: string;
  }>;
  messages: Array<{
    id: string; conversationId: string; authorId: string; authorName: string;
    content: string; createdAt: string; receipt: false;
  }>;
  total: number;
  nonReceipt: true;
  rule: string;
  note: string;
}

/**
 * 任务讨论（Q3 §5）：conversation.taskId = 任务 id 的消息流。
 * 会话是任务的讨论附件（挂在任务上，不独立成域）；讨论内容永不写任务状态、不产生回执。
 */
export async function getTaskDiscussionView(
  pool: Pool,
  tenantId: string,
  opts: { taskId?: string; now?: Date; limit?: number },
): Promise<TaskDiscussionView> {
  const now = opts.now ?? new Date();
  const taskId = str(opts.taskId)?.trim() ?? '';
  if (!taskId) throw pageFail('MISSING_FIELD', '缺少参数 taskId', 400);
  const limit = clampLimit(opts.limit, 100);

  const taskRes = await pool.query<{ key: string; doc: Json }>(
    `select key, doc from records_data where tenant_id = $1 and kind = $2 and key = $3`,
    [tenantId, KIND_COLLABORATION, taskId],
  );
  const taskRow = taskRes.rows[0];
  if (!taskRow) throw pageFail('TASK_NOT_FOUND', `协同任务 ${taskId} 不存在`, 404);

  const convRes = await pool.query<{ key: string; doc: Json }>(
    `select key, doc from records_data
      where tenant_id = $1 and kind = $2 and doc->>'taskId' = $3
      order by coalesce(doc->>'lastMessageAt','') desc, key asc`,
    [tenantId, KIND_CONVERSATION, taskId],
  );
  const conversations = convRes.rows.map((r) => {
    const d = r.doc;
    return {
      id: String(d.id ?? r.key),
      title: String(d.title ?? r.key),
      participantCount: Number(d.participantCount ?? 0),
      lastMessageAt: String(d.lastMessageAt ?? ''),
      unreadCount: Number(d.unreadCount ?? 0),
      taskId: String(d.taskId ?? taskId),
    };
  });
  const convIds = [...new Set([...conversations.map((c) => c.id), ...convRes.rows.map((r) => r.key)])];

  let messages: TaskDiscussionView['messages'] = [];
  if (convIds.length) {
    const msgRes = await pool.query<{ key: string; doc: Json }>(
      `select key, doc from records_data
        where tenant_id = $1 and kind = $2 and doc->>'conversationId' = any($3::text[])
        order by coalesce(doc->>'createdAt','') asc, key asc
        limit $4`,
      [tenantId, KIND_CONVERSATION_MESSAGE, convIds, limit],
    );
    messages = msgRes.rows.map((r) => ({
      id: String(r.doc.id ?? r.key),
      conversationId: String(r.doc.conversationId ?? ''),
      authorId: String(r.doc.authorId ?? ''),
      authorName: String(r.doc.authorName ?? r.doc.authorId ?? ''),
      content: String(r.doc.content ?? ''),
      createdAt: String(r.doc.createdAt ?? ''),
      receipt: false as const,
    }));
  }

  const task = decorateTask(taskRow.key, taskRow.doc);
  return {
    view: 'task-discussion',
    asOf: now.toISOString(),
    taskId,
    task,
    taskStatus: String(task.status ?? ''),
    conversations,
    messages,
    total: messages.length,
    nonReceipt: true,
    rule: FOUR_WORD_RULES[4],
    note: '会话=任务的讨论附件（conversation.taskId=任务 id）；讨论内容不进证据链、不写任务状态、不产生回执（receipt 恒 false）。',
  };
}

export interface OverdueListView {
  view: 'overdue';
  asOf: string;
  items: Array<Json & { overdueDays: number }>;
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
  withoutDueAt: number;
  invalidDueAt: number;
  rule: string;
  note: string;
}

/**
 * 超期清单（Q3 §5）：WHERE dueAt<now() AND status≠done，只对有 dueAt 的任务计算。
 * 无到期日（dueAt 为空）的任务不计入逾期——沿用 MGT-01「无到期日不给逾期数」口径；
 * 非法 dueAt 字符串单独计数上报，不静默丢掉也不参与逾期。
 */
export async function getOverdueListView(
  pool: Pool,
  tenantId: string,
  opts: { now?: Date; limit?: number; offset?: number } = {},
): Promise<OverdueListView> {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const limit = clampLimit(opts.limit);
  const offset = clampOffset(opts.offset);
  const openWhere = `tenant_id = $1 and kind = $2 and coalesce(doc->>'status','pending') <> 'done'`;

  const [rows, withoutR] = await Promise.all([
    pool.query<{ key: string; doc: Json }>(
      `select key, doc from records_data where ${openWhere} and coalesce(doc->>'dueAt','') <> ''`,
      [tenantId, KIND_COLLABORATION],
    ),
    pool.query<{ c: string }>(
      `select count(*)::text c from records_data where ${openWhere} and coalesce(doc->>'dueAt','') = ''`,
      [tenantId, KIND_COLLABORATION],
    ),
  ]);

  const overdue: Array<Json & { overdueDays: number }> = [];
  let invalidDueAt = 0;
  for (const r of rows.rows) {
    const dueRaw = String(r.doc.dueAt ?? '');
    const dueMs = Date.parse(dueRaw);
    if (!Number.isFinite(dueMs)) { invalidDueAt += 1; continue; }
    if (dueMs >= nowMs) continue;
    const overdueDays = Math.max(1, Math.floor((nowMs - dueMs) / 86_400_000));
    overdue.push({ ...decorateTask(r.key, r.doc), overdueDays });
  }
  overdue.sort((a, b) => {
    const da = String(a.dueAt ?? '');
    const db = String(b.dueAt ?? '');
    return da.localeCompare(db) || String(a.id).localeCompare(String(b.id));
  });
  const total = overdue.length;
  const items = overdue.slice(offset, offset + limit);

  return {
    view: 'overdue',
    asOf: now.toISOString(),
    items,
    total,
    limit,
    offset,
    truncated: offset + items.length < total,
    withoutDueAt: Number(withoutR.rows[0]?.c ?? 0),
    invalidDueAt,
    rule: FOUR_WORD_RULES[2],
    note: '只对有 dueAt 且 dueAt<now 且 status≠done 的任务计算超期；无到期日的任务不计入逾期（MGT-01 口径）。',
  };
}

/** 统一入口（GET page/collaboration/views?view=...）：按视图名分派，未知视图 400。 */
export async function queryDerivedView(
  pool: Pool,
  tenantId: string,
  view: string,
  params: Record<string, string | undefined> = {},
): Promise<MyTodoView | InFlightHandoffsView | ReminderSummaryView | TaskDiscussionView | OverdueListView> {
  const v = String(view ?? '').trim();
  switch (v) {
    case 'my-todo':
      return getMyTodoView(pool, tenantId, {
        employeeId: params.employeeId,
        employeeCode: params.employeeCode,
        limit: params.limit === undefined ? undefined : Number(params.limit),
        offset: params.offset === undefined ? undefined : Number(params.offset),
      });
    case 'in-flight':
      return getInFlightHandoffsView(pool, tenantId, {
        sourceKind: params.sourceKind,
        fromRole: params.fromRole,
        toRole: params.toRole,
        limit: params.limit === undefined ? undefined : Number(params.limit),
        offset: params.offset === undefined ? undefined : Number(params.offset),
      });
    case 'reminder-summary':
      return getReminderSummaryView(pool, tenantId, {
        limit: params.limit === undefined ? undefined : Number(params.limit),
      });
    case 'task-discussion':
      return getTaskDiscussionView(pool, tenantId, {
        taskId: params.taskId,
        limit: params.limit === undefined ? undefined : Number(params.limit),
      });
    case 'overdue':
      return getOverdueListView(pool, tenantId, {
        limit: params.limit === undefined ? undefined : Number(params.limit),
        offset: params.offset === undefined ? undefined : Number(params.offset),
      });
    default:
      throw pageFail('INVALID_VIEW', `view 需为 ${DERIVED_VIEW_IDS.join('/')} 之一，收到 ${v || '(空)'}`, 400);
  }
}

/** 视图清单（供端点/页面/证据说明派生视图来自任务本体，不是新表）。 */
export function describeDerivedViews(): Json {
  return {
    ontology: KIND_COLLABORATION,
    rules: [...FOUR_WORD_RULES],
    statusWriters: [...TASK_STATUS_WRITERS],
    messageRoutes: [...MESSAGE_CONVERSATION_ROUTES],
    views: DERIVED_VIEW_DEFS,
  };
}
