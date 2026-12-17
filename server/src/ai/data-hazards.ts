/**
 * ai/data-hazards.ts —— 数据陷阱登记（P15，2026-12-13）
 *
 * 为什么要有这个文件：AI 幻觉最容易被「看起来能用、实际是脏数据」的字段触发。
 * 下面每一条都是本轮实测撞到的（不是猜的），例如 production_order.status 39,035 行全是 draft，
 * 若 AI 按状态说「全厂未开工」，那就是拿真实字段编出了一个假结论——比编单号更难发现。
 *
 * 用法：
 *   ① 装配进 system 消息头部（hazardsToMessage），要求涉及这些字段时必须写「未取得」；
 *   ② 校验器（ai/verifier.ts）第 V8 条据此判定 hazardMisuse。
 *
 * 维护：新增陷阱必须附实测证据（命令 + 数字），没有证据不许加。
 */

export interface DataHazard {
  id: string;
  /** 字段/表 */
  target: string;
  /** 实测到的问题 */
  problem: string;
  /** 实测证据（命令或数字） */
  evidence: string;
  /** 禁止行为（写进提示词原文） */
  forbid: string;
  /** 判定危险词（回答里出现这些词 + 命中 target 关键词 → 疑似误用） */
  triggerWords: string[];
}

export const DATA_HAZARDS: DataHazard[] = [
  {
    id: 'HZ-1',
    target: 'production_order.status',
    problem: '全部 39,035 行都是 draft（状态未迁移）',
    evidence: "select status,count(*) from production_order group by 1 → draft|39035",
    forbid: '不得用 production_order.status 判断「未开工 / 已完工 / 进行中」，进度只能用报工与完工明细推断',
    // 「未开工」「进行中」这类是正常叙述（"本人待开工 0 条"），不能当违规信号；
    // 只留明确在"按状态下结论"的说法（审计实测：全开后会全站误报，F46 修）
    triggerWords: ['状态判断', '状态为 draft', '均为 draft', '按 draft'],
  },
  {
    id: 'HZ-2',
    target: 'created_at（route_revision / material_lot 等迁移表）',
    problem: 'created_at 是灌库时间，不是业务发生时间',
    evidence: 'route_revision / material_lot 的 created_at 全部落在 2026-12-03 08:03:43 同一秒附近',
    forbid: '不得把 created_at 当作业务发生日期、不得据此算「近 90 天新增」或库龄',
    triggerWords: ['创建于', '新增于', '按创建时间'],
  },
  {
    id: 'HZ-3',
    target: 'legacy.full.khddnr.lastUpdateDate',
    problem: '该字段全库为空',
    evidence: "count(doc->>'lastUpdateDate') 有值行数 = 0，min/max 均为 null",
    forbid: '不得说「订单最近更新于……」，更新时间无从取得',
    triggerWords: ['最近更新', '最后更新', '更新时间'],
  },
  {
    id: 'HZ-4',
    target: 'legacy.full.clrkdnr.csj',
    problem: 'csj 是数值（−1163.62 ~ 999.08），不是日期',
    evidence: "min(doc->>'csj')=-1163.62 / max=999.08",
    forbid: '不得对 clrkdnr.csj 做日期比较或格式化输出',
    triggerWords: ['收货时间为', '入库日期为', '到货日期为'],
  },
  {
    id: 'HZ-5',
    target: 'sales_order.due_on',
    problem: '交期含 1900-01-01 等脏值',
    evidence: 'min(due_on) = 1900-01-01',
    forbid: '交期早于 2000 年一律视为脏值，必须标注「交期缺失」而不是报逾期几十年',
    triggerWords: ['1900-01-01', '交期缺失', '逾期 19'],
  },
  {
    id: 'HZ-6',
    target: 'material_lot.manufactured_on',
    problem: '该字段全库为空',
    evidence: 'count(manufactured_on 有值) = 0',
    forbid: '不得计算批次库龄或生产日期',
    triggerWords: ['批次库龄', '批次年龄', '批次生产日期为'],
  },
  {
    id: 'HZ-7',
    target: 'dispatch_order / dispatch_item / dispatch_event',
    problem: '三表当前均 0 行（派工到人尚未上线产生数据）',
    evidence: 'dispatch_order 0 / dispatch_item 0 / dispatch_event 0',
    forbid: '不得声称「本人有派工单」「已派工未开工」，只能说明派工尚未产生',
    triggerWords: ['已派工给', '本人有派工单', '已派工未'],
  },
  {
    id: 'HZ-8',
    target: 'user_account.employee_id / user_role',
    problem: 'user_account 466 行 employee_id 全空；user_role 仅 5 行',
    evidence: 'employee_id 全空；user_role count = 5',
    forbid: '不得按登录账号推断某人的岗位权限，权限只能来自 employment_assignment',
    triggerWords: ['权限为', '账号权限', '角色权限'],
  },
  {
    id: 'HZ-9',
    target: 'quality_case / quality_disposition_*',
    problem: '质量处置类结构化表均为 0 行',
    evidence: 'quality_case 0 / quality_disposition_decision 0 / quality_disposition_scope 0',
    forbid: '不得说「已处置 / 已放行 / 已评审」，处置环节无记录可核',
    triggerWords: ['已处置', '已放行', '已评审', '处置完成'],
  },
  {
    id: 'HZ-10',
    target: 'legacy.full.product / product_spec.code',
    problem: '8,576 个编码是「产品码#单号#序号」组合码，纯产品码去重仅 945',
    evidence: "组合码 8,576 / product_spec 10,473；纯产品码去重 945",
    forbid: '统计物料覆盖率前必须先按编码形态拆分，否则分母虚高（会得出「9,078 产品缺物料」的错误结论）',
    triggerWords: ['物料覆盖率', '缺物料比例', '产品总数达'],
  },
];

const byId = new Map(DATA_HAZARDS.map((h) => [h.id, h]));

export function hazardOf(id: string): DataHazard | undefined {
  return byId.get(id);
}

/** 装配进 system 消息：放在事实块之前——先告诉它哪些字段不能用，再看数据。 */
export function hazardsToMessage(ids?: string[]): string {
  const list = ids && ids.length
    ? ids.map((id) => byId.get(id)).filter((h): h is DataHazard => Boolean(h))
    : DATA_HAZARDS;
  if (!list.length) return '';
  return [
    '',
    '【数据陷阱 · 以下字段不可用或会误判（实测）】',
    ...list.map((h) => `- ${h.id} ${h.target}：${h.problem}（证据：${h.evidence}）。${h.forbid}。`),
    '凡涉及上述字段的结论，一律写「未取得」或说明口径限制；不得绕过本条用别的字段硬凑结论。',
  ].join('\n');
}

/**
 * V8 预筛：回答里同时出现「字段关键词」与「断言词」时返回命中的陷阱。
 * 说明：这是**可疑**判定，最终仍由人工看校验条；但命中即降级为 block（宁严不宽）。
 */
export function suspectHazardMisuse(answer: string, ids?: string[]): DataHazard[] {
  const list = ids && ids.length
    ? ids.map((id) => byId.get(id)).filter((h): h is DataHazard => Boolean(h))
    : DATA_HAZARDS;
  const text = String(answer ?? '');
  const hit: DataHazard[] = [];
  for (const h of list) {
    // 只按 triggerWords 里的叙述性断言词判：字段名本身出现在回答里是正常的（AI 可能正在说明不可用）
    const assertWords = h.triggerWords.filter((w) => !/^[a-z_.]+$/i.test(w));
    if (assertWords.some((w) => text.includes(w))) {
      // 若同一句里已明确写「未取得 / 不可用 / 无法核对」，视为合规说明，不判违规
      // 「不得/不能/不应/禁止 + 该字段」是正确口径说明（如"不能用 status 判断进度"），不判违规
      const compliant = /未取得|不可用|无法核对|无记录|不设时间窗|尚未产生|不得|不能|不应|禁止/.test(text);
      if (!compliant) hit.push(h);
    }
  }
  return hit;
}
