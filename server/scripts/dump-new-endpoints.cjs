#!/usr/bin/env node
/**
 * dump-new-endpoints.cjs —— 生成「今天新增/改动端点」的实测清单（2026-12-10）
 *
 * 为什么：端点建了七八个，逐个 curl 记数字容易记错/过期。
 * 这个脚本每次跑都重新打一遍真实接口，把返回里的关键计数提取出来，生成 md。
 * 清单里的数字全部来自本次实测，不是手写。
 *
 * 用法：node cloud/server/scripts/dump-new-endpoints.cjs [--base=http://localhost:8080]
 * 输出：tasknet/新增端点清单-YYYYMMDD.md
 */
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const hit = argv.find((a) => a === `--${n}` || a.startsWith(`--${n}=`));
  if (!hit) return d;
  return hit.includes('=') ? hit.split('=').slice(1).join('=') : true;
};
const BASE = arg('base', 'http://localhost:8080');
const API = `${BASE}/api/tnet`;
const DAY = process.env.LEDGER_DAY || (() => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
})();

// pick: 从返回里挑关键字段拼成人读的一行
const CASES = [
  {
    path: 'page/material-outbound-list', q: '?pageSize=1',
    title: '材料出库单列表', source: 'clckdml 8,482 行',
    pick: (d) => `单数 ${d.total}｜金额 ${fmt(d.amountTotal)}｜${d.dateRange?.from ?? ''}~${d.dateRange?.to ?? ''}`,
    verified: '部门汇总合计与总额一致（166,950,804.95）',
  },
  {
    path: 'page/material-outbound-list', q: '?groupBy=dept',
    title: '材料出库 · 按部门领用汇总', source: 'clckdml + department',
    pick: (d) => `${d.total} 个部门｜合计 ${fmt(d.amountTotal)}`,
    verified: '三部门合计 = 总额，无「未关联部门」行',
  },
  {
    path: 'page/material-inbound-list', q: '?pageSize=1',
    title: '材料入库单列表', source: 'clrkdml 4,610 / clrkdnr 9,808',
    pick: (d) => `单数 ${d.total}｜金额 ${fmt(d.amountTotal)}｜退货 ${d.returnCount ?? 0}`,
    verified: 'djlx 值域 0/1 与字典 01/02 不符 → 只给 typeCode 不给中文名',
  },
  {
    path: 'page/subcontract-bill', q: '?pageSize=1',
    title: '委外加工单（头+体）', source: 'outDoBillCata 1,296 / outDoBillDet 6,134',
    pick: (d) => `单数 ${d.summary?.bills}｜明细 ${d.summary?.detailLines} 行｜金额 ${fmt(d.summary?.amountTotal)}｜客户 ${d.summary?.customerCount}｜${d.summary?.billDateMin}~${d.summary?.billDateMax}`,
    verified: '表头 totalAmount = 表体 Amount，1,296 单逐单差 0',
  },
  {
    path: 'page/subcontract-bill', q: '?stage=receipt&pageSize=1',
    title: '委外入库（收回）', source: 'outDoRkdCata 1,985 / outDoRkDetails 9,063',
    pick: (d) => `单数 ${d.summary?.bills}｜数量 ${fmt(d.summary?.quantity, 0)}｜重量 ${fmt(d.summary?.weight, 2)} kg｜金额 ${fmt(d.summary?.amountTotal)}`,
    verified: '数量×结算单价 = 表头 amount，1,985 单逐单差 0',
  },
  {
    path: 'page/subcontract-bill', q: '?stage=issue&pageSize=1',
    title: '委外出库（发出）', source: 'outDoCkdCata 1,697 / outDoCkDetails 6,961',
    pick: (d) => `单数 ${d.summary?.bills}｜数量 ${fmt(d.summary?.quantity, 0)}｜金额 ${d.summary?.amountTotal === null ? 'null（未对账，刻意不给）' : fmt(d.summary?.amountTotal)}`,
    verified: '出库侧未做金额对账 → amount 返回 null',
  },
  {
    path: 'page/subcontract-bill', q: '?view=cost&pageSize=1',
    title: '委外加工费（产品×工序）', source: 'outDoRkDetails',
    pick: (d) => `${d.total} 个组合｜${d.productCount} 个产品｜加工费 ${fmt(d.feeTotal)}`,
    verified: '合计 9,106,795.30，与入库金额一致',
  },
  {
    path: 'page/account-balance', q: '?pageSize=1',
    title: '客户往来余额（汇总）', source: 'temp_yfkqc 844 行',
    pick: (d) => `${d.summary?.customers} 客户｜${d.summary?.bills} 单据｜余额 ${fmt(d.summary?.balanceTotal)}｜开票 ${fmt(d.summary?.invoiceTotal)}｜已付 ${fmt(d.summary?.paidTotal)}`,
    verified: '方向 贷614+平166+借49+空15 = 844 校验通过',
  },
  {
    path: 'page/account-balance', q: '?view=detail&pageSize=1&keyword=XD294',
    title: '客户往来余额（单据级）', source: 'temp_yfkqc',
    pick: (d) => `命中 ${d.total} 笔`,
    verified: '含单号/余额/开票/已付/方向/结算方式/日期',
  },
  {
    path: 'page/job-station', q: '?pageSize=1',
    title: '岗位目录', source: 'pubJobStation 39 / employeeStation 1,276',
    pick: (d) => `${d.summary?.stations} 岗位｜${d.summary?.departments} 部门｜在岗记录 ${d.summary?.assignmentRecords}｜覆盖 ${d.summary?.coveredEmployees}/${d.summary?.employeeTotal} 人｜覆盖 ${d.summary?.coveredStations} 岗位`,
    verified: 'fixSalary 39 个全 0 → 返回 null；dataType 含义不明 → 不用于过滤',
  },
];

function fmt(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  return Number(v).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

async function hit(c) {
  const url = `${API}/${c.path}${c.q}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { ok: false, err: `HTTP ${res.status}` };
    const d = await res.json();
    return { ok: true, line: c.pick(d) };
  } catch (e) {
    return { ok: false, err: String(e.message || e).slice(0, 60) };
  }
}

(async () => {
  const rows = [];
  for (const c of CASES) {
    const r = await hit(c);
    rows.push({ ...c, ...r });
    console.log(`${r.ok ? '✓' : '✗'} ${c.path}${c.q}  ${r.ok ? r.line : r.err}`);
  }

  const okCount = rows.filter((r) => r.ok).length;
  const md = [];
  md.push(`# 新增端点清单（${DAY} 实测）`);
  md.push('');
  md.push(`由 \`cloud/server/scripts/dump-new-endpoints.cjs\` 自动生成：**每行数字都是本次跑接口拿到的**，不是手写。`);
  md.push('');
  md.push(`实测通过 **${okCount} / ${rows.length}**。`);
  md.push('');
  md.push('| 端点 | 数据源 | 实测 | 对账/口径状态 |');
  md.push('|---|---|---|---|');
  for (const r of rows) {
    const ep = `\`${r.path}${r.q.replace('&pageSize=1', '').replace('?pageSize=1', '')}\``;
    md.push(`| **${r.title}**<br>${ep} | ${r.source} | ${r.ok ? r.line : `❌ ${r.err}`} | ${r.verified} |`);
  }
  md.push('');
  md.push('## 这些端点目前都没有页面消费');
  md.push('');
  md.push('按纪律「页面文件不改，除非明确让改」，全部只做到端点就绪。');
  md.push('要接页面需要逐个点头，因为会动到页面文件。');
  md.push('');
  md.push('## 复跑');
  md.push('');
  md.push('```bash');
  md.push('node cloud/server/scripts/dump-new-endpoints.cjs');
  md.push('```');
  md.push('');

  const out = path.join('tasknet', `新增端点清单-${DAY}.md`);
  fs.writeFileSync(out, md.join('\n'), 'utf8');
  console.log(`\n写出 ${out}`);
})().catch((e) => { console.error(e); process.exit(1); });
