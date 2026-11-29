#!/usr/bin/env tsx
/**
 * gen-endpoints.ts —— R1：用 TS AST 重做前端端点盘点（替代 M2 的路径字符串扫描）。
 *
 * 为什么重做（2026-11-29 M4 评审 P0-1）：
 *   `gen-rest-map.ts` 用正则 `[a-z0-9/_-]+` 扫源码，遇大写就截断
 *   （`billTracking` → `bill`），且把 `const API_BASE = '/api/tnet/x'` 当成端点，
 *   丢掉模板后缀 `${API_BASE}/list`。结果 "后端登记 239 条 / 后端独有 52 条"
 *   全是前端与前端自己比的伪影。
 *
 * 本脚本解析真实调用点：
 *   · 变量声明里的字符串常量（API_BASE 等）→ 名称→字面量映射
 *   · 模板字面量 / `+` 拼接 → 还原成完整 URL（未知插值记 `{}`）
 *   · `client.get/post/put/patch/delete(url, ...)` 与 `fetch(url, {method})`
 *     → 得到 (METHOD, endpoint)
 *   · 测试文件单独标记（默认不计入生产面）
 *
 * 用法：
 *   npx tsx scripts/gen-endpoints.ts [--write] [--include-tests]
 * 输出：tasknet/M4-端点对照表.md（--write 时）
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..'); // mrpmes/（scripts → server → cloud → mrpmes）
const RENDERER = join(ROOT, 'client/renderer/src');
const CONTRACTS_INDEX = join(ROOT, 'cloud/contracts/schemas/INDEX.json');
const MANIFEST = join(ROOT, 'cloud/server/src/http/handler-manifest.json');
const OUT_MD = join(ROOT, 'tasknet/M4-端点对照表.md');
const OUT_JSON = join(ROOT, 'tasknet/M4-端点对照表.json');

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

interface Endpoint {
  method: string;
  url: string;
  file: string;
  line: number;
  isTest: boolean;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function isTestFile(p: string): boolean {
  return /\.test\.(ts|tsx)$/.test(p) || /\.spec\.(ts|tsx)$/.test(p);
}

/** 逐文件解析：返回该文件内可静态还原的端点。 */
function parseFile(path: string): Endpoint[] {
  const text = readFileSync(path, 'utf-8');
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const consts = new Map<string, ts.Node>();

  // 收集 const 初始值（含函数体内），供模板还原
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      consts.set(n.name.text, n.initializer);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  const resolve = (node: ts.Node | undefined, depth = 0): string | undefined => {
    if (!node || depth > 4) return undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return resolve(node.expression, depth + 1);
    if (ts.isTemplateExpression(node)) {
      let s = node.head.text;
      for (const span of node.templateSpans) {
        const v = resolve(span.expression, depth + 1);
        s += (v ?? '{}') + span.literal.text;
      }
      return s;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = resolve(node.left, depth + 1);
      const r = resolve(node.right, depth + 1);
      return l === undefined || r === undefined ? undefined : l + r;
    }
    if (ts.isIdentifier(node)) {
      const init = consts.get(node.text);
      return init ? resolve(init, depth + 1) : undefined;
    }
    return undefined;
  };

  const out: Endpoint[] = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const push = (method: string, url: string, node: ts.Node): void => {
    if (!url.includes('/api/tnet')) return;
    out.push({
      method, url: url.replace(/\$\{[^}]*\}/g, '{}').replace(/\{[^}]*\}/g, '{}'),
      file: relative(RENDERER, path), line: lineOf(node), isTest: isTestFile(path),
    });
  };

  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      // client.get(url, ...) / apiClient.post(...)
      if (ts.isPropertyAccessExpression(callee) && HTTP_METHODS.has(callee.name.text)) {
        const url = resolve(n.arguments[0]);
        if (url) push(callee.name.text.toUpperCase(), url, n);
      }
      // fetch(url, { method: 'POST' })
      if (ts.isIdentifier(callee) && callee.text === 'fetch') {
        const url = resolve(n.arguments[0]);
        if (url) {
          let method = 'GET';
          const opt = n.arguments[1];
          if (opt && ts.isObjectLiteralExpression(opt)) {
            for (const prop of opt.properties) {
              if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'method') {
                method = (resolve(prop.initializer) ?? 'GET').toUpperCase();
              }
            }
          }
          push(method, url, n);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// ── 后端真相：契约 594 + handler 139 ─────────────────────────
interface ContractApi { api_id: string; kind: string }
interface ManifestEntry { apiId: string }

function loadBackend(): { apis: Map<string, string>; handlers: Set<string> } {
  const idx = JSON.parse(readFileSync(CONTRACTS_INDEX, 'utf-8')) as { apis: ContractApi[] };
  const apis = new Map<string, string>();
  for (const a of idx.apis) apis.set(a.api_id, a.kind); // command → POST, query → GET
  const man = JSON.parse(readFileSync(MANIFEST, 'utf-8')) as { entries: ManifestEntry[] };
  return { apis, handlers: new Set(man.entries.map((e) => e.apiId)) };
}

/** endpoint → 可能的 apiId 候选（kebab→camel，逐段点连接）。 */
function candidates(url: string): string[] {
  const path = url.replace(/^.*\/api\/tnet\//, '').split('?')[0];
  const segs = path.split('/').filter(Boolean)
    .map((s) => s.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase()));
  const out: string[] = [];
  out.push(segs.join('.'));
  // 去掉首段（page 等页面聚合层）再试
  if (segs.length > 1) out.push(segs.slice(1).join('.'));
  // 末段与倒数第二段组合（资源+动作）
  if (segs.length >= 2) out.push([segs[segs.length - 2], segs[segs.length - 1]].join('.'));
  return [...new Set(out)];
}

function main(): void {
  const write = process.argv.includes('--write');
  const includeTests = process.argv.includes('--include-tests');

  const files = walk(RENDERER);
  const all: Endpoint[] = [];
  for (const f of files) all.push(...parseFile(f));

  const prod = all.filter((e) => !e.isTest);
  const scope = includeTests ? all : prod;

  // 去重（method+url），保留首个调用点
  const uniq = new Map<string, Endpoint & { count: number }>();
  for (const e of scope) {
    const k = `${e.method} ${e.url}`;
    const hit = uniq.get(k);
    if (hit) hit.count++;
    else uniq.set(k, { ...e, count: 1 });
  }

  const { apis, handlers } = loadBackend();
  const rows = [...uniq.values()].sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));

  const matched: Array<{ e: Endpoint & { count: number }; apiId: string; hasHandler: boolean }> = [];
  const unmatched: Array<Endpoint & { count: number }> = [];
  for (const e of rows) {
    const hit = candidates(e.url).find((c) => apis.has(c));
    if (hit) matched.push({ e, apiId: hit, hasHandler: handlers.has(hit) });
    else unmatched.push(e);
  }

  const withHandler = matched.filter((m) => m.hasHandler);
  const methodMismatch = matched.filter((m) => {
    const kind = apis.get(m.apiId);
    const want = kind === 'query' ? 'GET' : 'POST';
    return m.e.method !== want;
  });

  console.log(`前端端点（去重，${includeTests ? '含测试' : '仅生产'}）: ${rows.length}`);
  console.log(`  ├ 能对上契约 apiId: ${matched.length}（其中有 handler: ${withHandler.length}）`);
  console.log(`  ├ 对不上契约（域/路径不存在）: ${unmatched.length}`);
  console.log(`  └ 方法不一致（契约 kind 推出的 method ≠ 调用 method）: ${methodMismatch.length}`);
  console.log(`测试文件端点: ${all.length - prod.length}`);

  if (!write) return;

  const L: string[] = [];
  const a = (s = ''): void => void L.push(s);
  a('# M4 端点对照表（AST 生成）');
  a();
  a('> `npx tsx cloud/server/scripts/gen-endpoints.ts --write`;口径：TS AST 解析真实调用点');
  a('> 后端真相：`cloud/contracts/schemas/INDEX.json`（594）+ `handler-manifest.json`（139）');
  a();
  a('## 一、总览');
  a();
  a('| 指标 | 数值 |');
  a('|---|---|');
  a(`| 前端端点（method+url 去重，仅生产代码） | ${rows.length} |`);
  a(`| 　└ 能对上契约 apiId | ${matched.length} |`);
  a(`| 　　　└ 其中后端有 handler（可打） | ${withHandler.length} |`);
  a(`| 　└ 对不上契约 | ${unmatched.length} |`);
  a(`| 方法不一致（会在联调时报 405/400） | ${methodMismatch.length} |`);
  a(`| 测试文件端点（已排除） | ${all.length - prod.length} |`);
  a();
  a('## 二、可端到端打通的端点（对上 apiId 且有 handler）');
  a();
  a('| METHOD | endpoint | apiId | 调用点 |');
  a('|---|---|---|---|');
  for (const m of withHandler) {
    a(`| ${m.e.method} | \`${m.e.url}\` | \`${m.apiId}\` | ${m.e.file}:${m.e.line} |`);
  }
  a();
  a('## 三、对上 apiId 但后端无 handler（501，需 M2 遗留补实现）');
  a();
  a('| METHOD | endpoint | apiId | 调用点 |');
  a('|---|---|---|---|');
  for (const m of matched.filter((x) => !x.hasHandler)) {
    a(`| ${m.e.method} | \`${m.e.url}\` | \`${m.apiId}\` | ${m.e.file}:${m.e.line} |`);
  }
  a();
  a('## 四、方法不一致（必须先改，否则联调必错）');
  a();
  for (const m of methodMismatch) {
    const kind = apis.get(m.apiId);
    a(`- \`${m.e.method} ${m.e.url}\` → apiId \`${m.apiId}\`（kind=${kind}，应为 ${kind === 'query' ? 'GET' : 'POST'}）← ${m.e.file}:${m.e.line}`);
  }
  a();
  a('## 五、对不上契约（域缺失，M4-c 域级决策对象）');
  a();
  const byDomain = new Map<string, Array<Endpoint & { count: number }>>();
  for (const e of unmatched) {
    const d = e.url.replace(/^.*\/api\/tnet\//, '').split('/')[0] || '(root)';
    const arr = byDomain.get(d) ?? [];
    arr.push(e);
    byDomain.set(d, arr);
  }
  a('| 域 | 端点数 |');
  a('|---|---|');
  for (const [d, arr] of [...byDomain.entries()].sort((x, y) => y[1].length - x[1].length)) {
    a(`| ${d} | ${arr.length} |`);
  }
  a();
  a('<details><summary>展开逐条</summary>');
  a();
  for (const e of unmatched) a(`- \`${e.method} ${e.url}\` ← ${e.file}:${e.line}`);
  a();
  a('</details>');

  writeFileSync(OUT_MD, L.join('\n'), 'utf-8');
  writeFileSync(OUT_JSON, JSON.stringify({
    total: rows.length,
    matched: matched.map((m) => ({ method: m.e.method, url: m.e.url, apiId: m.apiId, hasHandler: m.hasHandler })),
    unmatched: unmatched.map((e) => ({ method: e.method, url: e.url, file: e.file, line: e.line })),
    methodMismatch: methodMismatch.map((m) => ({ method: m.e.method, url: m.e.url, apiId: m.apiId, kind: apis.get(m.apiId) })),
  }, null, 1), 'utf-8');
  console.log(`✓ 已写 ${relative(ROOT, OUT_MD)} 与 .json`);
}

main();
