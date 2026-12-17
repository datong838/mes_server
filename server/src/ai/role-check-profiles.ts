/**
 * ai/role-check-profiles.ts —— 25 个岗位的核对 profile（P15，2026-12-13 用户令）
 *
 * 用户原话：「每个岗位对应的数据维度范围和数据获取要确定（为 AI 干活做好数据资料准备）」
 *            「想让 AI 辅助核对什么，必须按照这个岗位定制流程规则纪律 + 验收闸门，约束 AI 幻觉」
 *
 * 每个 profile 回答四个问题：
 *   ① domains   本岗负责哪些数据域（域 → 真源表见 P15 文档第二节矩阵）
 *   ② must      回答里必须出现的字段（少一个 = 不完整，校验器 V5 判 warn）
 *   ③ discipline 本岗业务纪律（写进 system，违反即业务错误）
 *   ④ gates     验收闸门：什么样的回答算「核完了」（可判定，不是形容词）
 *
 * 另带 hazards（引用的数据陷阱编号）与 noSource（无源域如实说明）。
 * 无逐行真源的岗位（22 能源等）照样有 profile——诚实地说「无源 + 待接哪些表」，
 * 而不是从表里消失（用户令：那么多岗位呢，除非无可靠真源）。
 */

export interface RoleCheckProfile {
  roleId: string;
  roleName: string;
  /** 数据域（人话，直接进提示词） */
  domains: string[];
  /** 取数时间窗天数；0 = 本域无业务时间轴，按存量核对 */
  windowDays: number;
  /** 回答必须给的字段 */
  must: string[];
  /** 业务纪律（写进 system） */
  discipline: string[];
  /** 验收闸门（可判定） */
  gates: string[];
  /** 引用的数据陷阱 */
  hazards: string[];
  /** 无源域：说明 + 待接入表 */
  noSource?: string[];
  /** 本岗可运行的核对规则 id（实现见 page/role-check-items.page.ts） */
  rules: string[];
}

export const ROLE_CHECK_PROFILES: RoleCheckProfile[] = [
  {
    roleId: 'ROLE-01', roleName: '销售业务员',
    domains: ['客户需求', '报价', '订单'],
    windowDays: 90,
    must: ['客户单号', '工单号', '报价号', '数量', '交期'],
    discipline: [
      '客户单号（khddbh）与生产工单号（wfddbh）是两套业务键，不得混用或互相替代',
      '报价未审价通过不得转订单；报价数量与订单数量不一致必须单列',
    ],
    gates: [
      '每个订单必须同时给出客户单号与工单号，缺一即不完整',
      '报价与订单数量差异必须给差值，不得只说「有差异」',
    ],
    hazards: ['HZ-10', 'HZ-5'],
    rules: ['sales-key-mixed', 'quote-noprice'],
  },
  {
    roleId: 'ROLE-02', roleName: '客服跟单',
    domains: ['订单交付', '分批发货', '变更加工'],
    windowDays: 90,
    must: ['订单号', '订货量', '已发量', '欠量', '交期', '有无排产'],
    discipline: [
      '欠量 = 订货量 − 已发量，算术必须自洽',
      '无排产工序的订单不得承诺交期；只能说明「需计划先下达排产」',
    ],
    gates: [
      '逐单给出「订 / 已发 / 欠」三个数并复核差值',
      '必须区分「有排产」与「无排产」两类，各给张数',
    ],
    hazards: ['HZ-3', 'HZ-5'],
    rules: ['order-undershipped', 'order-due-nosched'],
  },
  {
    roleId: 'ROLE-03', roleName: '销售主管',
    domains: ['报价审价', '客户信用', '订单变更'],
    windowDays: 90,
    must: ['报价号', '比价行数', '审价状态', '订单号'],
    discipline: [
      '审价未通过的报价不得转订单',
      '同一客户同产品多份报价必须指出最新有效版本',
    ],
    gates: [
      '比价行数与报价行数必须给出一致性结论',
      '未审价报价必须单独列出数量',
    ],
    hazards: ['HZ-10'],
    rules: ['quote-nomatch', 'quote-noprice'],
  },
  {
    roleId: 'ROLE-04', roleName: '产品工程师',
    domains: ['产品规格', '参数', '编码形态'],
    windowDays: 0,
    must: ['产品码', '规格版本', '参数完整性'],
    discipline: [
      '组合编码「产品码#单号#序号」不是产品码，统计时必须先拆形态',
      '同产品多有效修订必须指出哪一版在被订单引用',
    ],
    gates: [
      '给出纯产品码数量与组合码数量两个数，不得只给总数',
      '「无规格」判定必须落到具体产品码，不得只给比例',
    ],
    hazards: ['HZ-10', 'HZ-2'],
    noSource: ['规格表无业务时间轴（created_at 为灌库时间），按存量结构核对，不设时间窗'],
    rules: ['spec-combocode', 'spec-dupcode'],
  },
  {
    roleId: 'ROLE-05', roleName: '工艺负责人',
    domains: ['路线', '工序', 'BOM'],
    windowDays: 0,
    must: ['路线版本', '工序数', '工序顺序'],
    discipline: [
      '路线未发布不得排产',
      '工序顺序断号必须指出断在哪两序之间',
    ],
    gates: [
      '路线步骤数与 route_step 实际行数一致',
      '顺序异常必须给出工序码，不得只给条数',
    ],
    hazards: ['HZ-2'],
    noSource: ['路线/工序表无业务时间轴，按存量结构核对'],
    rules: ['route-nostep', 'route-seqgap'],
  },
  {
    roleId: 'ROLE-06', roleName: '计划员',
    domains: ['订单需求', '排产覆盖', '派工依据'],
    windowDays: 90,
    must: ['订单号', '欠量', '有无排产工序', '交期'],
    discipline: [
      '无排产记录的订单不得直接派工，必须先补排产',
      '交期以 khddnr.jhsj 为准，不得用订货日期代替',
    ],
    gates: [
      '缺口必须定位到「计划未下达」或「现场未执行」二者之一，不许含糊',
      '逐单给出欠量并复核 = 订货 − 已发',
    ],
    hazards: ['HZ-3', 'HZ-5', 'HZ-7'],
    rules: ['plan-nosched', 'plan-overdue'],
  },
  {
    roleId: 'ROLE-07', roleName: '生产主管',
    domains: ['当班报工', '工序执行', '余量'],
    windowDays: 90,
    must: ['报工笔数', '工序', '报工量', '计划量'],
    discipline: [
      '不得用 production_order.status 判断进度（全为 draft）',
      '报工量小于计划量必须给出差值与涉及工序',
    ],
    gates: [
      '同一工序的报工量与计划量必须成对出现',
      '进度结论必须说明依据是报工记录而非订单状态',
    ],
    hazards: ['HZ-1', 'HZ-2'],
    rules: ['ws-report-gap'],
  },
  {
    roleId: 'ROLE-08', roleName: '班组长',
    domains: ['派工执行', '扫码报工', '班组交接'],
    windowDays: 90,
    must: ['派工单', '工序', '计划量', '报工量'],
    discipline: [
      '未派工不得记报工；派工到人是唯一待办来源',
      '班组交接必须有当班报工与未完成项',
    ],
    gates: [
      '派工与报工必须逐条对应，不能只给汇总数',
      '派工表为空时必须说明「派工尚未上线」，不得编派工单号',
    ],
    hazards: ['HZ-7', 'HZ-1'],
    rules: ['team-open-task'],
  },
  {
    roleId: 'ROLE-09', roleName: '操作工',
    domains: ['本人报工', '本人工时', '工序'],
    windowDays: 90,
    must: ['报工笔数', '工时', '工序'],
    discipline: [
      '工时以 statWorkerDaily 为准，产量以 production_report / labor_entry 为准，两者不可互相替代',
      '只能核对本人数据，不得引用他人报工',
    ],
    gates: [
      '报工笔数与工时须成对给出；只有其一即不完整',
      '单日工时异常（>12h 或 <1h）必须单列，不得合并成平均',
    ],
    hazards: ['HZ-7'],
    rules: ['op-todo', 'op-nohour', 'op-hour-jump'],
  },
  {
    roleId: 'ROLE-10', roleName: '检验员/化验员',
    domains: ['完工记录', '质量状态', '不良原因'],
    windowDays: 90,
    must: ['完工单/批号', '数量', 'qaState', 'badReason'],
    discipline: [
      '不良原因不得合并统计，必须按原因分别计数',
      '未记录原因的不良行必须单列，不得归入「其他」',
    ],
    gates: [
      '不良率必须自算并给出分子分母',
      'qaState 取值必须说明含义（0/1/2），不得含糊成「异常」',
    ],
    hazards: ['HZ-9'],
    rules: ['qa-bad', 'qa-state2'],
  },
  {
    roleId: 'ROLE-11', roleName: '质量负责人',
    domains: ['不合格处置', '放行', '免检额度'],
    windowDays: 90,
    must: ['隔离批号', '不良数量', '处置状态'],
    discipline: [
      '处置记录为空时不得判定「已处置 / 可放行」',
      '免检额度必须有依据，不得默认放行',
    ],
    gates: [
      '每条不良必须给「是否有处置记录」的明确结论',
      '处置环节无数据时必须写「未取得」，不得用完工状态代替',
    ],
    hazards: ['HZ-9'],
    noSource: ['处置类结构化表全 0 行（quality_case / quality_disposition_*），处置环节无真源；待接入后方可核对放行'],
    rules: ['qa-undisposed'],
  },
  {
    roleId: 'ROLE-12', roleName: '模具管理员',
    domains: ['模具台账', '使用记录', '返修'],
    windowDays: 90,
    must: ['模具号', '使用记录', '状态'],
    discipline: [
      '模具使用记录与台账状态必须交叉核对',
      '超期未回厂必须单列，不得混在「在库」里',
    ],
    gates: [
      '每个模具号须给出最近使用日期或明确「近90天无使用」',
      '台账缺尺寸/材质必须逐个列出模具号',
    ],
    hazards: ['HZ-2'],
    noSource: ['模具台账无业务时间轴（zdrq 仅 26 行在近90天）'],
    rules: ['mold-use', 'mold-nospec'],
  },
  {
    roleId: 'ROLE-13', roleName: '采购员',
    domains: ['采购到货', '欠量', '催交'],
    windowDays: 90,
    must: ['采购单号', '采购量', '实收量', '欠量', '采购期限'],
    discipline: [
      '欠量 = 采购量 − 实收量；退货冲抵必须说明后重算',
      '无收货记录不得记实收为 0 就算了结，必须标「未到货」',
    ],
    gates: [
      '逐行复核欠量算术（容差 0.01）',
      '超期行必须标逾期天数，不得与未到期混列',
    ],
    hazards: ['HZ-4'],
    rules: ['buy-short', 'buy-overdue', 'buy-supplier-cluster'],
  },
  {
    roleId: 'ROLE-14', roleName: '采购主管/委外协调',
    domains: ['采购催交', '委外分次回收', '供应商欠料'],
    windowDays: 90,
    must: ['采购单号', '采购量', '实收量', '欠量', '委外发出/回收量'],
    discipline: [
      '委外发出量与回收量必须配对，余量 = 发出 − 回收',
      '同供应商多单欠料必须聚合成一条，指出集中度',
    ],
    gates: [
      '欠量算术逐行复核',
      '供应商集中欠料须给单数与合计欠量（分单位，不得跨单位相加）',
    ],
    hazards: ['HZ-4'],
    rules: ['buy-short', 'buy-overdue', 'buy-supplier-cluster', 'subcontract-balance'],
  },
  {
    roleId: 'ROLE-15', roleName: '收货员/仓管',
    domains: ['实收', '结存', '库位', '呆滞'],
    windowDays: 90,
    must: ['物料码', '实收量', '结存', '近90天出库量'],
    discipline: [
      '结存是快照，不等于期间发生额；两者不可混用',
      '入库时间轴失效（csj 是数值），不得声称「某日入库」',
    ],
    gates: [
      '负结存必须逐物料列出',
      '呆滞判定必须给「有结存 + 近90天零出库」两个条件',
    ],
    hazards: ['HZ-4', 'HZ-6'],
    noSource: ['入库单无可用业务时间轴（clrkdnr.csj 为数值、accDate 仅 24 行有值），收货按实收字段核对，不设时间窗'],
    rules: ['gr-short', 'wh-negative', 'wh-idle'],
  },
  {
    roleId: 'ROLE-16', roleName: '发货员/物流调度',
    domains: ['发货单', '拣配', '签收', '退回'],
    windowDays: 90,
    must: ['发货单号', '客户', '发货数量', '签收状态'],
    discipline: [
      '已发未签收不得确认收入',
      '发货无拣配记录必须单列，不得当作已出库',
    ],
    gates: [
      '发货数量与订单已发量必须能对上',
      '签收状态缺失时必须写「签收未回」而不是「已签收」',
    ],
    hazards: [],
    rules: ['ship-unsettled', 'ship-noready'],
  },
  {
    roleId: 'ROLE-17', roleName: '结算会计',
    domains: ['结算来源', '发票', '核销'],
    windowDays: 90,
    must: ['单据号', '金额', '来源单', '未核销额'],
    discipline: [
      '未核销不等于坏账，不得直接结论「收不回」',
      '结算行必须有来源单，无来源的必须单列',
    ],
    gates: [
      '金额与未核销额须成对给出',
      '无来源结算行必须给条数并说明口径',
    ],
    hazards: [],
    rules: ['settle-nosource', 'fin-uncancel'],
  },
  {
    roleId: 'ROLE-18', roleName: '出纳',
    domains: ['收付款', '核销', '票据'],
    windowDays: 90,
    must: ['单据号', '金额', '客户/供应商', '未核销额'],   // 「客户/供应商」二选一，命中任一即算覆盖
    discipline: [
      '核销必须与原单据对应，不得跨客户核销',
      '应付余额以 blanceAmount 为准',
    ],
    gates: [
      '未核销额与单据金额须给出一致性结论',
      '应付余额须标注数据期间（该源最新为 2025-09）',
    ],
    hazards: [],
    rules: ['fin-uncancel', 'fin-payable'],
  },
  {
    roleId: 'ROLE-19', roleName: '财务主管/成本会计',
    domains: ['成本', '期间', '应付'],
    windowDays: 0,
    must: ['账簿明细', '期间', '金额', '来源'],
    discipline: [
      '成本期间与应付期间可能不同步，必须分别标注',
      '缺来源的成本行不得估算填充',
    ],
    gates: [
      '期间不一致必须明确指出差在哪个期间',
      '成本来源缺失必须给条数，不得只给结论',
    ],
    hazards: [],
    noSource: ['成本/应付数据期间较老（应付款最新 2025-09，账簿明细 600 行），按存量核对，不设时间窗'],
    rules: ['cost-period-gap', 'fin-payable'],
  },
  {
    roleId: 'ROLE-20', roleName: '人事/薪资专员',
    domains: ['任职', '合同', '工时', '在岗'],
    windowDays: 90,
    must: ['工号', '任职', '合同期限', '工时'],
    discipline: [
      '在岗只计 employee.status=active 且任职有效',
      '离职人员不得计入在岗，也不得作为派工候选人',
    ],
    gates: [
      '无工号在岗人员必须逐个列出',
      '岗位无人必须给岗位名，不得只给总数',
    ],
    hazards: ['HZ-8'],
    rules: ['hr-nocode', 'hr-vacant', 'hr-contract-expire'],
  },
  {
    roleId: 'ROLE-21', roleName: '维修员/设备主管',
    domains: ['设备台账', '维保', '备件'],
    windowDays: 0,
    must: ['设备号', '型号', '位置', '状态'],
    discipline: [
      '无维保流水时不得编造维保记录或保养周期',
      '设备台账缺项必须逐台列出',
    ],
    gates: [
      '台账完整率须给分子分母',
      '维保记录缺失时必须写「未接入」并给待接入表名',
    ],
    hazards: [],
    noSource: ['维保流水表不存在（无 equipment_maintenance），只能核对台账完整性；待接入维保流水后方可核对保养执行'],
    rules: ['eq-incomplete'],
  },
  {
    roleId: 'ROLE-22', roleName: '能源管理员',
    domains: ['表计', '读数', '分摊'],
    windowDays: 0,
    must: [],
    discipline: [
      '本域无真源，任何读数与分摊都不得给出具体数值',
    ],
    gates: [
      '必须明确回答「本域无逐行数据源」，并列出待接入表',
    ],
    hazards: [],
    noSource: ['能源表计目录仅 1 行（legacy.schema.energyMeterCata），无读数与分摊流水；待接入表计读数、能源单价、分摊规则三张表'],
    rules: [],
  },
  {
    roleId: 'ROLE-23', roleName: '文控员/审阅人',
    domains: ['受控文件', '版本', '审阅'],
    windowDays: 0,
    must: ['文件号', '版本', '审阅人', '生效范围'],
    discipline: [
      '未审阅不得发布；版本受控必须有审阅记录',
    ],
    gates: [
      '文件版本与审阅人须成对出现',
      '审阅记录缺失时必须说明来源，不得假设已审',
    ],
    hazards: [],
    noSource: ['文档受控表待确认（当前知识库为静态 TS 定义，非业务表）；确认前只给静态目录，不编版本流转'],
    rules: ['doc-version-gap'],
  },
  {
    roleId: 'ROLE-24', roleName: '系统管理员',
    domains: ['账号', '角色', '岗位映射', '配置'],
    windowDays: 0,
    must: ['账号', '角色', '岗位', '映射状态'],
    discipline: [
      'user_account.employee_id 全空，不得按账号推断人员岗位权限',
      '岗位与角色族映射以 role-position-map 为准',
    ],
    gates: [
      '映射缺失必须给出岗位名与角色 id 两侧',
      '账号无员工关联必须给条数并说明影响（无法做人员级核对）',
    ],
    hazards: ['HZ-8'],
    rules: ['cfg-nomap', 'cfg-account-nolink'],
  },
  {
    roleId: 'ROLE-25', roleName: '厂长/经营管理',
    domains: ['交付卡点', '采购卡点', '生产报工'],
    windowDays: 90,
    must: ['交付', '采购', '生产', '责任'],
    discipline: [
      '只看不改，不直接编辑业务事实',
      '跨部门结论必须落到具体单号与数值，不得泛泛而谈',
    ],
    gates: [
      '交付/采购/生产三域各给至少 1 条可执行结论',
      '每域必须说明缺口在哪一端（计划/采购/现场）',
    ],
    hazards: ['HZ-1', 'HZ-5', 'HZ-7'],
    rules: ['mg-delivery', 'mg-buy', 'mg-report'],
  },
];

const byRole = new Map(ROLE_CHECK_PROFILES.map((p) => [p.roleId, p]));

export function profileOf(roleId: string): RoleCheckProfile | undefined {
  return byRole.get(roleId);
}

/** 装配进 system：本岗职责 + 纪律 + 闸门。事实块之前、陷阱之后。 */
export function profileToMessage(p: RoleCheckProfile): string {
  const w = p.windowDays > 0
    ? `取数时间窗：近 ${p.windowDays} 天（窗外的存量只给计数，不列明细）`
    : '取数口径：本域无业务时间轴，按存量核对（不设时间窗）';
  return [
    '',
    `【本岗核对规则 · ${p.roleName}（${p.roleId}）】`,
    `负责数据域：${p.domains.join('、')}。${w}。`,
    p.must.length ? `回答必须给出：${p.must.join(' / ')}（缺任一项即为不完整）。` : '',
    ...p.discipline.map((d, i) => `纪律${i + 1}：${d}。`),
    ...p.gates.map((g, i) => `验收闸门${i + 1}：${g}。`),
    ...(p.noSource ?? []).map((n) => `无源说明：${n}。`),
  ].filter(Boolean).join('\n');
}

/** 全量自检：profile 覆盖 25 岗、闸门 ≥1、无源岗必须有说明。供单测与演练 L0 调用。 */
export function validateProfiles(): string[] {
  const problems: string[] = [];
  const need = Array.from({ length: 25 }, (_, i) => `ROLE-${String(i + 1).padStart(2, '0')}`);
  const have = new Set(ROLE_CHECK_PROFILES.map((p) => p.roleId));
  for (const id of need) if (!have.has(id)) problems.push(`缺 profile：${id}`);
  for (const p of ROLE_CHECK_PROFILES) {
    if (!p.gates.length) problems.push(`${p.roleId} 无验收闸门`);
    if (!p.domains.length) problems.push(`${p.roleId} 无数据域`);
    if (!p.rules.length && !p.noSource?.length) problems.push(`${p.roleId} 既无规则也无无源说明（会看起来像没接线）`);
  }
  return problems;
}
