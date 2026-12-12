#!/usr/bin/env node
/**
 * 页面 → 实际调用的端点 映射（静态，覆盖全部 /page/* 路由）
 *
 * 为什么要有：此前的分类（A/B/C/D/E）是按「页面 slug 与端点名相同」匹配出来的，
 * 名字不同就漏判（如 /page/labor-quota 调的是 labor-quota/list）。
 * 这份改用**组件源码里真实出现的 /api 路径**，不再猜名字。
 *
 * 输入：client/renderer/src/routes/*.tsx（domains / generated / generatedClient / 根 router）
 * 输出：tasknet/数据契约卡/页面端点映射.csv
 *   页面 | 组件文件 | 是否设计件(-demo/-preview/journey) | 静态端点 | 是否发请求
 *
 * 注意：静态扫只能证明"代码里写了这个 URL"，不能证明运行时真调到（条件分支/未挂载）。
 *      要证明真调到，用 verify-e-pages.cjs 的运行时抓包。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'client/renderer/src');
const ROUTE_DIR = path.join(SRC, 'routes');
const OUT = path.join(ROOT, 'tasknet/数据契约卡/页面端点映射.csv');

const ROUTE_FILES = ['domains.tsx', 'generated.tsx', 'generatedClient.tsx'].map((f) => path.join(ROUTE_DIR, f));
const EXTRA_FILES = [path.join(SRC, 'router.tsx')];

function readImports(file) {
  const src = fs.readFileSync(file, 'utf8');
  const map = new Map();
  const re = /import\s+(?:([A-Za-z0-9_$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*'([^']+)'/g;
  for (const m of src.matchAll(re)) {
    const [, dflt, named, from] = m;
    if (dflt) map.set(dflt, from);
    if (named) {
      for (const part of named.split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop().trim();
        if (name) map.set(name, from);
      }
    }
  }
  return { src, map };
}

function resolveFile(from, importerDir) {
  if (!from.startsWith('.')) return null;
  let p = path.resolve(importerDir, from);
  const cands = [p, p + '.tsx', p + '.ts', p.replace(/\.jsx?$/, '.tsx'), p.replace(/\.jsx?$/, '.ts')];
  for (const c of cands) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return null;
}

// 从组件源码抽端点：/api/tnet/xxx 与 常量拼接（const X = '/api/tnet/a'; X + '/list'）
function extractEndpoints(file) {
  const src = fs.readFileSync(file, 'utf8');
  const eps = new Set();
  for (const m of src.matchAll(/['"`](\/api\/tnet\/[A-Za-z0-9/_${}.:-]+)['"`]/g)) {
    eps.add(m[1].replace(/\$\{[^}]*\}/g, '{}'));
  }
  // 反引号模板里带变量的（如 `/api/tnet/${x}/list`）上面已归一为 {}
  for (const m of src.matchAll(/client\.(?:get|post|put|patch|delete)<[^>]*>\(\s*['"`]([^'"`]+)['"`]/g)) {
    const v = m[1];
    if (v.startsWith('/api/tnet/')) eps.add(v);
    else if (!v.startsWith('http') && !v.startsWith('/api/')) eps.add('(相对) ' + v);
  }
  // 2026-12-08 修正：原来只认 `client.*`，漏掉 `apiClient/http/api/httpClient` 等注入名，
  // 导致已接线的页（如 /page/mold-retirement 用 apiClient）被算成"无请求"。
  const hasFetch = /\b(?:client|http|api|apiClient|httpClient|fetcher)\s*\.\s*(?:get|post|put|patch|delete|request)\s*[(<]|fetch\(|axios/.test(src);
  return { eps: [...eps], hasFetch };
}

const DESIGN = /-demo$|-preview$|journey$|task-route$|-walkthrough$|-review$/;

/**
 * 2026-12-10 补：组件常把取数写在同目录 hook/model 里（如 CustomerConfirm → useSpecVersions.ts），
 * 只扫组件文件本身会把它记成「无请求」（实测 /page/customer-confirm 已接 page/customer-spec-versions 却记 N）。
 * 这里补一层「组件文件显式 import 的本地模块」，不递归太深（一层足够覆盖 use- / model 的命名惯例）。
 */
function endpointsOfComponent(file) {
  const own = extractEndpoints(file);
  let eps = [...own.eps];
  let hasFetch = own.hasFetch;
  const { map } = readImports(file);
  const dir = path.dirname(file);
  const skip = new Set();
  for (const from of map.values()) {
    if (skip.has(from)) continue;
    skip.add(from);
    const f = resolveFile(from, dir);
    if (!f || f === file) continue;
    const r = extractEndpoints(f);
    eps = eps.concat(r.eps);
    hasFetch = hasFetch || r.hasFetch;
  }
  return { eps: [...new Set(eps)], hasFetch };
}

const rows = [];
const seen = new Set();

for (const rf of [...ROUTE_FILES, ...EXTRA_FILES]) {
  if (!fs.existsSync(rf)) continue;
  const { src, map } = readImports(rf);
  const dir = path.dirname(rf);
  // path: '...' ... render/element: <Comp
  // 2026-12-10 修：原正则 `path:'…'[\s\S]{0,400}?(render:|element:)<Comp` 会**跨过路由边界**——
  // 若某条路由的 render 是 Fragment 包裹（`render: () => <><RealDataNote …/>`），
  // `<(字母` 落空，量词继续膨胀，把**下一条路由**的 render 抢过来。
  // 实测后果：/page/reporting 被配成 ActualObservationWorkspace，
  // 而 /page/actual-observation（domains.tsx:814 确实存在）整条从映射表消失 → 415 页分母漏页。
  // 改法：先按 path: 切块，只在「本条 path 到下一个 path 之间」找组件。
  const WRAPPERS = new Set(['RealDataNote', 'ContextHint', 'Suspense', 'Fragment', 'ErrorBoundary']);
  const pathHits = [...src.matchAll(/path:\s*['"]([^'"]+)['"]/g)];
  for (let i = 0; i < pathHits.length; i++) {
    const p = pathHits[i][1];
    if (!p.startsWith('/page/')) continue;
    const segEnd = i + 1 < pathHits.length ? pathHits[i + 1].index : src.length;
    const seg = src.slice(pathHits[i].index, segEnd);
    // 块内所有 JSX 首标签，取第一个不是「包裹件」的
    const tags = [...seg.matchAll(/<([A-Z][A-Za-z0-9_$]*)/g)].map((m) => m[1]);
    const comp = tags.find((t) => !WRAPPERS.has(t));
    if (!comp) continue;
    const key = p + '|' + comp;
    if (seen.has(key)) continue;
    seen.add(key);
    let file = null;
    const from = map.get(comp);
    // 本文件内定义（import 不到）→ 标 unknown
    if (from) file = resolveFile(from, dir);
    // 根 router 常见 lazy(() => import('...'))，此处未处理
    let eps = [];
    let hasFetch = false;
    if (file) {
      const r = endpointsOfComponent(file);
      eps = r.eps;
      hasFetch = r.hasFetch;
    }
    rows.push({ page: p, comp, file: file ? path.relative(ROOT, file) : '', design: DESIGN.test(p) ? 'Y' : '', eps, hasFetch });
  }
}

rows.sort((a, b) => a.page.localeCompare(b.page));
const head = ['页面', '组件', '组件文件', '设计件', '端点(静态)', '代码里有请求'];
const csv = [head.join(',')].concat(
  rows.map((r) =>
    [r.page, r.comp, r.file, r.design, r.eps.join(' | '), r.hasFetch ? 'Y' : 'N']
      .map((v) => `"${String(v).replace(/"/g, "'")}"`)
      .join(','),
  ),
);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, csv.join('\n') + '\n');

const n = (f) => rows.filter(f).length;
console.log(`页面 ${rows.length} 条 → ${OUT}`);
console.log(`  组件文件已解析：${n((r) => r.file)}  未解析：${n((r) => !r.file)}`);
console.log(`  有请求：${n((r) => r.hasFetch)}  无请求：${n((r) => !r.hasFetch)}`);
console.log(`  设计件(-demo 等)：${n((r) => r.design)}`);
console.log(`  有请求且非设计件：${n((r) => r.hasFetch && !r.design)}  ← 这批才是"已接数据"的真候选`);
