#!/usr/bin/env node
/**
 * build-unwired-disposition.cjs —— 134 个「零请求但有表格行」页面的处置台账（2026-12-09）
 *
 * 输入：tasknet/数据契约卡/验收-有请求页-YYYYMMDD.csv（全站实测）
 * 输出：tasknet/数据契约卡/未接线134页处置.csv
 *
 * 处置口径（按 2026-12-08 定的门槛）：
 *   FLOW   流程/案例模拟器（含 initial()/无真实请求/identities[]/useWorkspaceReducer/synthetic）
 *          → 不接数据；保持版式；如需提示条，文案为「流程演练，数值为结构占位」
 *   SPEC   设计规范/状态展示页（状态实例/界面状态/八类界面…）
 *          → 不接数据；保持版式
 *   DATA   真数据页
 *          + 有候选端点 → CANDIDATE（人工核「页面业务对象 vs 端点行含义」，5 分钟/页）
 *          + 无候选端点 → NEEDS-SERVICE（要新建端点）或 SAMPLE（行对象老库没有）
 *   已带提示条（源码含 版式样张/流程演练）→ 标记 banner=Y
 */
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/ddt/work/projects/aiagent/mrpmes';
const LEDGER = path.join(ROOT, 'tasknet/数据契约卡');
const DAY = new Date().toISOString().slice(0, 10).replace(/-/g, '');

const parseLine = (line) => {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out.map((v) => v.trim());
};
const readCsv = (f) => {
  const p = path.join(LEDGER, f);
  if (!fs.existsSync(p)) return [];
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
  const head = parseLine(lines[0]);
  return lines.slice(1).filter(Boolean).map((l) => {
    const c = parseLine(l); const r = {};
    head.forEach((h, i) => (r[h] = c[i] ?? ''));
    return r;
  });
};

const FLOW = /无真实请求|initial[A-Za-z]*\(|identities\[|useWorkspaceReducer|synthetic|合成|模拟器/;
const SPEC = /状态实例|界面状态|常用界面|八类界面|离线待同步/;
const BANNER = /版式样张|流程演练|结构占位/;

function scanDir(file) {
  const dir = path.dirname(path.join(ROOT, file));
  let src = '';
  try {
    for (const f of fs.readdirSync(dir)) {
      if (/\.(ts|tsx)$/.test(f) && !f.includes('.test.')) src += fs.readFileSync(path.join(dir, f), 'utf8');
    }
  } catch (e) { /* ignore */ }
  return src;
}

const verify = readCsv(`验收-有请求页-${DAY}.csv`);
const map = readCsv('页面端点映射.csv');
const cand = readCsv('无请求页-端点候选.csv');

const byPage = new Map(map.map((r) => [r['页面'], r]));
const candByPage = new Map();
for (const c of cand) if (c['可用端点'] && !candByPage.has(c['页面'])) candByPage.set(c['页面'], c['可用端点']);

// 去重 + 只取「零请求但有行」
const rows = [];
const seen = new Set();
for (const v of verify) {
  const page = v['页面'];
  if (!page || seen.has(page)) continue;
  if (+(v['业务请求数'] || 0) > 0) continue;
  if (+(v['表格行数'] || 0) <= 0) continue;
  seen.add(page);

  const m = byPage.get(page) || {};
  const file = m['组件文件'] || '';
  const src = file ? scanDir(file) : '';
  const ep = candByPage.get(page) || m['端点(静态)'] || '';

  let kind = 'DATA';
  if (FLOW.test(src)) kind = 'FLOW';
  else if (SPEC.test(src)) kind = 'SPEC';

  // 源码里引用的 /api/tnet 端点（去重，最多 3 个）：用于区分「没有服务」与「服务写了但没被调用」
  const codeEps = [...new Set([...src.matchAll(/\/api\/tnet\/[A-Za-z0-9/_$-]+/g)].map((x) => x[0]))]
    .filter((x) => !/\$\{/.test(x))
    .slice(0, 3);

  let verdict;
  if (kind === 'FLOW') verdict = 'FLOW-keep';
  else if (kind === 'SPEC') verdict = 'SPEC-keep';
  else if (codeEps.length) verdict = 'CODE-EP';
  else if (ep) verdict = 'CANDIDATE';
  else verdict = 'NEEDS-SERVICE';

  rows.push({
    page, file, kind, verdict,
    ep: codeEps.length ? codeEps.join(' | ') : ep,
    banner: BANNER.test(src) ? 'Y' : '',
    rows: v['表格行数'],
  });
}

rows.sort((a, b) => a.verdict.localeCompare(b.verdict) || a.page.localeCompare(b.page));

const head = ['页面', '组件文件', '类型', '处置', '候选端点', '已有提示条', '表格行数'];
const csv = [head, ...rows.map((r) => [r.page, r.file, r.kind, r.verdict, r.ep, r.banner, r.rows])]
  .map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
  .join('\n');
fs.writeFileSync(path.join(LEDGER, '未接线134页处置.csv'), csv + '\n');

const tally = rows.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] || 0) + 1), a), {});
console.log('总页数', rows.length);
console.log('处置分布', JSON.stringify(tally));
console.log('已有提示条', rows.filter((r) => r.banner === 'Y').length);
for (const v of ['CANDIDATE', 'NEEDS-SERVICE']) {
  const list = rows.filter((r) => r.verdict === v);
  console.log(`\n${v} (${list.length}):`);
  console.log(list.map((r) => `${r.page}${r.ep ? '→' + r.ep : ''}`).join('\n'));
}
