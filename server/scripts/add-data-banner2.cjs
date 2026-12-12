#!/usr/bin/env node
/**
 * add-data-banner2.cjs —— 从 domains.tsx 反解「真正被挂载」的组件文件再加提示条
 *
 * 为什么重写：处置表的「组件文件」常指向数据版（generatedClient 挂的那个），
 * 而运行时先命中 domains.tsx（table.find 首个生效）。改数据版在运行时看不见，
 * 改到真取数页更是假话。所以必须按路由表反向解析。
 *
 * 用法：
 *   node add-data-banner2.cjs --acc=20261208 --dry
 *   node add-data-banner2.cjs --acc=20261208 --limit=12
 */
const fs = require('fs');
const path = require('path');

const SRC = '/Users/ddt/work/projects/aiagent/mrpmes/client/renderer/src';
const LEDGER = '/Users/ddt/work/projects/aiagent/mrpmes/tasknet/数据契约卡';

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
const int = (v) => { const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const accDay = (argv.find((a) => a.startsWith('--acc=')) || '').split('=')[1]
  || new Date().toISOString().slice(0, 10).replace(/-/g, '');
const limit = Number((argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1] || (argv.includes('--all') ? Infinity : 12));

const domains = fs.readFileSync(path.join(SRC, 'routes/domains.tsx'), 'utf8');

// 1) 标识符 → 模块说明符
const importMap = new Map();
for (const m of domains.matchAll(/import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s+from\s+'([^']+)'/g)) {
  const [, def, named, spec] = m;
  if (def) importMap.set(def, spec);
  if (named) for (const part of named.split(',')) {
    const name = part.trim().split(/\s+as\s+/).pop().trim();
    if (name) importMap.set(name, spec);
  }
}

// 2) path → 组件标识符（取 render 里第一个大写开头标识符）
const routeComp = new Map();
for (const m of domains.matchAll(/\{\s*path:\s*'([^']+)',[\s\S]{0,200}?render:\s*\(\)\s*=>\s*(?:\(\s*)?<([A-Za-z_$][\w$]*)/g)) {
  if (!routeComp.has(m[1])) routeComp.set(m[1], m[2]);
}

const resolveFile = (spec) => {
  const base = path.resolve(SRC, 'routes', spec);
  const stem = base.replace(/\.jsx?$/, '');
  for (const cand of [base, `${stem}.tsx`, `${stem}.ts`, path.join(stem, 'index.tsx'), path.join(stem, 'index.ts')]) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  return null;
};

// 3) 目标页 = 零请求且有行
const acc = readCsv(`验收-有请求页-${accDay}.csv`);
const best = new Map();
for (const r of acc) {
  const p = r['页面']; const v = [int(r['业务请求数']), int(r['表格行数'])];
  const cur = best.get(p);
  if (!cur || v[0] > cur[0] || (v[0] === cur[0] && v[1] > cur[1])) best.set(p, v);
}

const NOTE = '本页是版式样张：表格里的单号、金额、数量等为结构占位（用来说明字段含义与版式），不是业务数据，不作为依据。真实数据见台账登记的已接线页面；本页接线时只替换数据，不改版式。';
const ROOT_RE = /(\n(\s*)return\s*\(?\s*)(<>|<(div|main|section|article)\b[^>\n]*>)/;

const EXCLUDE = /^\/page\/(design-|endpoint-overview|quick-stats)/;
const targets = [];
const skipped = [];
for (const [page, [calls, rows]] of best) {
  if (calls > 0 || rows <= 0) continue;
  if (EXCLUDE.test(page)) { skipped.push([page, '设计/技术说明页，行不是业务数据']); continue; }
  const comp = routeComp.get(page);
  const spec = comp && importMap.get(comp);
  const file = spec && resolveFile(spec);
  if (!file) { skipped.push([page, '未解析到挂载组件']); continue; }
  const src = fs.readFileSync(file, 'utf8');
  if (src.includes('版式样张') || src.includes('结构占位') || src.includes('role="note"')) continue;
  if (/fetch\(|\/api\/tnet|liveClient|httpClient|createHttp\w*Api/.test(src)) { skipped.push([page, '挂载组件本身在取数']); continue; }
  const hasRoot = ROOT_RE.test(src) || /\breturn\s*<(main|div|section|article)\b/.test(src);
  if (!hasRoot) { skipped.push([page, '无根元素(返回子组件/片段)']); continue; }
  targets.push({ page, comp, file: path.relative('/Users/ddt/work/projects/aiagent/mrpmes', file) });
}

const results = [];
for (const t of targets.slice(0, limit)) {
  const abs = path.join('/Users/ddt/work/projects/aiagent/mrpmes', t.file);
  const src = fs.readFileSync(abs, 'utf8');
  const all = [...src.matchAll(new RegExp(ROOT_RE.source, 'g'))];
  let m = all.length ? all[all.length - 1] : null;
  if (!m) {
    // 行内写法：`;return <main ...>`（不换行）
    const inline = [...src.matchAll(/\breturn\s*(<(main|div|section|article)\b[^>\n]*>)/g)];
    if (!inline.length) { results.push({ ...t, status: 'NO_ROOT' }); continue; }
    const im = inline[inline.length - 1];
    m = { index: im.index, 0: im[0], 1: im[0].slice(0, im[0].indexOf('<')), 2: '', 3: im[1] };
  }
  const inject = `\n${m[2]}  <p role="note" className="rp-warn" style={{ margin: '0 0 12px' }}>${NOTE}</p>`;
  if (!dry) {
    fs.writeFileSync(abs, src.slice(0, m.index) + m[1] + m[3] + inject + src.slice(m.index + m[0].length), 'utf8');
  }
  results.push({ ...t, status: dry ? 'DRY-OK' : 'WROTE' });
}

console.log(`可处理 ${targets.length} 页，本次 ${Math.min(limit, targets.length)}：`);
for (const r of results) console.log(`  ${r.status} ${r.page}  ← ${r.file}`);
console.log(`\n跳过 ${skipped.length} 页：`);
for (const [p, why] of skipped.slice(0, 20)) console.log(`  - ${p}: ${why}`);
console.log(dry ? '\n[dry-run] 未写文件' : '\n已写入，下一步必须验 DOM');
