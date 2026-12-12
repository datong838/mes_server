#!/usr/bin/env node
/**
 * compare-dual-versions.cjs —— 同一路径「视觉版 vs 数据版」模型差异（2026-12-09）
 *
 * 背景（D-37）：router.tsx 是 `...DOMAIN_ROUTES, ...GENERATED_CLIENT_ROUTES`，先命中者生效。
 * 55 条路径两表都有：domains 挂视觉组件（新版式、无取数），generatedClient 挂数据版（有 client、旧版式）。
 * 于是"页面显示写死数据"不是写法问题，是两套实现并存。
 *
 * 本脚本对每条重复路径取两边的组件文件，抽 `<th>` 列名，算列重合度：
 *   overlap >= 0.8 → SAME-MODEL：可以只把数据版取数逻辑搬进视觉组件（版式不动）
 *   0.3 ~ 0.8      → PARTIAL：搬一部分，缺的列标「来源缺失」
 *   < 0.3          → DIFF-MODEL：两套讲的是不同业务对象，搬不动，需用户定（改模型 or 保版式）
 *
 * 输出：tasknet/数据契约卡/双版本模型对照.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/ddt/work/projects/aiagent/mrpmes';
const SRC = path.join(ROOT, 'client/renderer/src');
const LEDGER = path.join(ROOT, 'tasknet/数据契约卡');

function readRoutes(file) {
  const src = fs.readFileSync(path.join(SRC, file), 'utf8');
  // import {A, B} from '...'
  const imports = {};
  // 具名导入：import {A, B} from '...'
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*'([^']+)'/g)) {
    for (const n of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      imports[n.replace(/\s+as\s+.*/, '')] = m[2];
    }
  }
  // 默认导入：import Name from '...'（domains.tsx 大量用这种）
  for (const m of src.matchAll(/import\s+([A-Za-z0-9_]+)\s*,\s*\{[^}]*\}\s*from\s*'([^']+)'/g)) {
    imports[m[1]] = m[2];
  }
  for (const m of src.matchAll(/import\s+([A-Za-z0-9_]+)\s+from\s*'([^']+)'/g)) {
    imports[m[1]] = m[2];
  }
  const out = [];
  const re = /path:\s*'([^']+)',\s*\n\s*title:\s*'([^']*)',\s*\n\s*render:\s*\(\)\s*=>\s*<([A-Za-z0-9_]+)/g;
  for (const m of src.matchAll(re)) {
    out.push({ path: m[1], title: m[2], comp: m[3], imp: imports[m[3]] || '' });
  }
  return out;
}

/** 组件名 → 文件（相对 client/renderer/src） */
function fileOf(route) {
  if (!route.imp) return '';
  let rel = route.imp.replace(/^\.\.\//, '').replace(/\.js$/, '');
  const cands = [`${rel}.tsx`, `${rel}.ts`, `${rel}/index.tsx`];
  for (const c of cands) if (fs.existsSync(path.join(SRC, c))) return c;
  return '';
}

function columnsOf(rel) {
  if (!rel) return [];
  const abs = path.join(SRC, rel);
  if (!fs.existsSync(abs)) return [];
  const src = fs.readFileSync(abs, 'utf8');
  const ths = [...src.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return [...new Set(ths)];
}

const dom = readRoutes('routes/domains.tsx');
const gen = readRoutes('routes/generatedClient.tsx');
const genByPath = new Map(gen.map((r) => [r.path, r]));

const rows = [];
for (const d of dom) {
  const g = genByPath.get(d.path);
  if (!g) continue;
  const vFile = fileOf(d);
  const dFile = fileOf(g);
  const vCols = columnsOf(vFile);
  const dCols = columnsOf(dFile);
  const shared = vCols.filter((c) => dCols.includes(c));
  const overlap = vCols.length ? shared.length / vCols.length : 0;
  const verdict = dCols.length === 0 || vCols.length === 0
    ? 'NO-TABLE'
    : overlap >= 0.8 ? 'SAME-MODEL' : overlap >= 0.3 ? 'PARTIAL' : 'DIFF-MODEL';
  rows.push({
    path: d.path, visual: d.comp, visualFile: vFile, visualTitle: d.title,
    data: g.comp, dataFile: dFile,
    vCols: vCols.length, dCols: dCols.length, shared: shared.length,
    overlap: overlap.toFixed(2), verdict,
    detail: `视觉[${vCols.join('|')}] 数据[${dCols.join('|')}]`,
  });
}

rows.sort((a, b) => b.overlap - a.overlap);
const head = ['路径', '视觉组件', '视觉文件', '视觉标题', '数据组件', '数据文件', '视觉列数', '数据列数', '共有列', '重合度', '判定', '逐列对照'];
const csv = [head, ...rows.map((r) => [r.path, r.visual, r.visualFile, r.visualTitle, r.data, r.dataFile, r.vCols, r.dCols, r.shared, r.overlap, r.verdict, r.detail])]
  .map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
  .join('\n');
fs.writeFileSync(path.join(LEDGER, '双版本模型对照.csv'), csv + '\n');

const tally = rows.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] || 0) + 1), a), {});
console.log('重复路径', rows.length, JSON.stringify(tally));
for (const v of ['SAME-MODEL', 'PARTIAL', 'DIFF-MODEL']) {
  const list = rows.filter((r) => r.verdict === v);
  console.log(`\n${v} (${list.length}):`);
  console.log(list.map((r) => `${r.path} 重合${r.overlap} 视觉${r.vCols}列/数据${r.dCols}列`).join('\n'));
}
