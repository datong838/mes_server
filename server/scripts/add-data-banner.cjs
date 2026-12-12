#!/usr/bin/env node
/**
 * add-data-banner.cjs —— 给「零请求但有表格行」的数据页加版式样张提示（2026-12-09）
 *
 * 依据（全部实测，不靠命名推断）：
 *   ① 验收-有请求页-YYYYMMDD.csv：业务请求数=0 且 表格行数>0
 *   ② 未接线134页处置.csv：映射到组件文件
 *   ③ 源码里既无「结构占位/版式样张」也无 role="note" → 说明该页当前没有任何声明
 *
 * 做法：只在根元素内插入一条 <p role="note">，不动布局/结构/样式。
 *      文案区分两类：含业务字样（单号/金额/客户…）→「版式样张」；否则 →「设计样张」。
 *
 * 用法：
 *   node cloud/server/scripts/add-data-banner.cjs --dry
 *   node cloud/server/scripts/add-data-banner.cjs --limit=12
 *   node cloud/server/scripts/add-data-banner.cjs --all
 */
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/ddt/work/projects/aiagent/mrpmes';
const LEDGER = path.join(ROOT, 'tasknet/数据契约卡');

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
  const lines = fs.readFileSync(path.join(LEDGER, f), 'utf8').trim().split('\n');
  const head = parseLine(lines[0]);
  return lines.slice(1).filter(Boolean).map((l) => {
    const c = parseLine(l); const r = {};
    head.forEach((h, i) => (r[h] = c[i] ?? ''));
    return r;
  });
};
const int = (v) => {
  const n = Number(String(v ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const limit = Number((argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1] || (argv.includes('--all') ? Infinity : 12));

const accDay = (argv.find((a) => a.startsWith('--acc=')) || '').split('=')[1]
  || new Date().toISOString().slice(0, 10).replace(/-/g, '');
const acc = readCsv(`验收-有请求页-${accDay}.csv`);
const best = new Map();
for (const r of acc) {
  const p = r['页面'];
  const v = [int(r['业务请求数']), int(r['表格行数'])];
  const cur = best.get(p);
  if (!cur || v[0] > cur[0] || (v[0] === cur[0] && v[1] > cur[1])) best.set(p, v);
}
const disp = new Map(readCsv('未接线134页处置.csv').map((r) => [r['页面'], r]));

const BIZ = /(SO-|PO-|FH-|PD-|YS-\d|¥|单号|金额|客户|供应商|合计|批号|库位)/g;
const SKIP_DISPO = new Set(['FLOW-keep', 'SPEC-keep', 'WIRED-verified']);

const targets = [];
for (const [page, [calls, rows]] of best) {
  if (calls > 0 || rows <= 0) continue;
  const d = disp.get(page);
  if (!d) continue;
  if (SKIP_DISPO.has(d['处置'])) continue;
  const abs = path.join(ROOT, d['组件文件']);
  if (!fs.existsSync(abs)) continue;
  const src = fs.readFileSync(abs, 'utf8');
  if (src.includes('结构占位') || src.includes('版式样张') || src.includes('role="note"')) continue;
  const biz = (src.match(BIZ) || []).length;
  targets.push({ page, file: d['组件文件'], abs, dispo: d['处置'], rows, biz });
}
targets.sort((a, b) => b.biz - a.biz);

const NOTE_BIZ = '本页是版式样张：表格里的单号、金额、数量等为结构占位（用来说明字段含义与版式），不是业务数据，不作为依据。真实数据见台账登记的已接线页面；本页接线时只替换数据，不改版式。';
const NOTE_PLAIN = '本页是版式样张：表格内容为结构占位（用来说明字段含义与版式），不是业务数据，不作为依据。';

const ROOT_RE = /(\n(\s*)return\s*\(?\s*)(<>|<(div|main|section|article)\b[^>\n]*>)/;
const results = [];
for (const t of targets.slice(0, limit)) {
  const src = fs.readFileSync(t.abs, 'utf8');
  const m = ROOT_RE.exec(src);
  const rec = { page: t.page, biz: t.biz, status: '' };
  if (!m) { rec.status = 'NO_ROOT'; results.push(rec); continue; }
  const note = t.biz >= 3 ? NOTE_BIZ : NOTE_PLAIN;
  const inject = `\n${m[2]}  <p role="note" className="rp-warn" style={{ margin: '0 0 12px' }}>${note}</p>`;
  if (!dry) {
    const out = src.slice(0, m.index) + m[1] + m[3] + inject + src.slice(m.index + m[0].length);
    fs.writeFileSync(t.abs, out, 'utf8');
  }
  rec.status = dry ? 'DRY-OK' : 'WROTE';
  results.push(rec);
}

console.log(`候选 ${targets.length} 页，本次处理 ${Math.min(limit, targets.length)}：`);
for (const r of results) console.log(`  ${r.status.padEnd(6)} biz=${String(r.biz).padStart(3)} ${r.page}`);
console.log(dry ? '\n[dry-run] 未写入任何文件' : '\n已写入，请跑 tsc + 逐页渲染验证');
