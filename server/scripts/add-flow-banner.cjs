#!/usr/bin/env node
/**
 * add-flow-banner.cjs —— 给流程演练页加「结构占位」提示条（2026-12-09）
 *
 * 背景：52 个流程/案例页里显示的订单号、金额、数量都是结构占位（用于演示办理流程与校验），
 * 用户要求「任何页面不准出现假业务数据」。这些页不能接数据（没有对应实体），
 * 但必须让看的人知道哪些数字不是业务数据。
 *
 * 做法：只在根元素内部插入一条 <p role="note">，不动任何布局/结构/样式文件。
 * 用法：
 *   node cloud/server/scripts/add-flow-banner.cjs --dry        # 只报告能否定位根元素
 *   node cloud/server/scripts/add-flow-banner.cjs --limit=6    # 只处理前 6 个
 *   node cloud/server/scripts/add-flow-banner.cjs --all        # 全部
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

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const limitArg = (argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1];
const limit = limitArg ? Number(limitArg) : (argv.includes('--all') ? Infinity : 6);

const BANNER = '本页是流程演练页：页面中的单号、金额、数量为结构占位（用于展示办理步骤与校验规则），不是业务数据，不作为依据。真实数据见台账登记的已接线页面。';

const rows = readCsv('未接线134页处置.csv')
  .filter((r) => r['处置'] === 'FLOW-keep' && r['已有提示条'] !== 'Y')
  .slice(0, limit);

// 根元素候选：`return <>` / `return <div className="x">` / `return <main …>` / `return <section …>`
const ROOT_RE = /(\n\s*return\s+)(<>|<(div|main|section|article)\b[^>\n]*>)/;

const results = [];
for (const r of rows) {
  const rel = r['组件文件'];
  const abs = path.join(ROOT, rel);
  const rec = { page: r['页面'], file: rel, status: '' };
  if (!fs.existsSync(abs)) { rec.status = 'NOFILE'; results.push(rec); continue; }
  let src = fs.readFileSync(abs, 'utf8');
  if (src.includes('流程演练页')) { rec.status = 'ALREADY'; results.push(rec); continue; }
  // 只认「默认导出组件」内部的 return，避免把提示条插进抽屉/子组件（customer-demand 踩过）
  const expIdx = (() => {
    const m = /export\s+default\s+function\s+[A-Za-z0-9_]+/.exec(src);
    if (m) return m.index;
    const m2 = /export\s+default\s+[A-Za-z0-9_]+\s*;/.exec(src);
    return m2 ? m2.index : 0;
  })();
  const tail = src.slice(expIdx);
  const m = ROOT_RE.exec(tail);
  if (m) m.index += expIdx;
  if (!m) { rec.status = 'NO-ROOT'; results.push(rec); continue; }
  rec.status = `OK(${m[2] === '<>' ? 'fragment' : m[3]})`;
  if (dry) { results.push(rec); continue; }
  const insertAt = m.index + m[0].length;
  const note = `\n      <p role="note" style={{margin:'0 0 12px',padding:'8px 12px',border:'1px solid #d9b44a',borderRadius:8,background:'#fff8e1',fontSize:13,lineHeight:1.6}}>${BANNER}</p>`;
  src = src.slice(0, insertAt) + note + src.slice(insertAt);
  fs.writeFileSync(abs, src);
  results.push(rec);
}

for (const r of results) console.log(r.status.padEnd(14), r.page.padEnd(34), r.file);
const ok = results.filter((r) => r.status.startsWith('OK')).length;
console.log(`\n可插入 ${ok} / ${results.length}${dry ? '（dry-run 未写盘）' : '（已写入）'}`);
