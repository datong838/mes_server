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
 *
 * 2026-11-29 M4-c 修正：此前只抓 `/api/tnet/*`，遗漏前端真实存在的第二种前缀
 *   `/api/<domain>/*`（实测有 71+ 处真实调用点，如 `http.get('/api/subcontract/dispatch')`）。
 *   现在全前缀抓取并分类（tnet / bare），JSON 增加 prefix 与调用次数，
 *   tnet 子集的 260/6/1/254 基线保持不变（--write 后自检）。
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { contractKind } from './lib/contract-kind.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..'); // mrpmes/（scripts → server → cloud → mrpmes）
const RENDERER = join(ROOT, 'client/renderer/src');
const PAGE_DIR = join(ROOT, 'cloud/server/src/page');
const CONTRACTS_INDEX = join(ROOT, 'cloud/contracts/schemas/INDEX.json');
const MANIFEST = join(ROOT, 'cloud/server/src/http/handler-manifest.json');
const OUT_MD = join(ROOT, 'tasknet/散文件归档-20261221/M3M4方案族/M4-端点对照表.md');
const OUT_JSON = join(ROOT, 'tasknet/散文件归档-20261221/M3M4方案族/M4-端点对照表.json');

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

/** 被跳过的动态路径计数（整段是插值、无法归域），用于说明盘点口径的边界。 */
let SKIPPED_DYNAMIC = 0;

/**
 * base-relative 调用（`client.get('/tnet/complaints')`）：基址 `/api` 由调用方注入，
 * 字面量里没有 `/api/`，所以既进不了端点表，也进不了声明面。
 * 不能静默丢弃——这类调用说明"该页面在接后端"，只是 URL 需要拼基址才能还原。
 */
const RELATIVE_CALLS: Array<{ url: string; method: string; file: string; line: number }> = [];

interface Endpoint {
  method: string;
  url: string;
  file: string;
  line: number;
  isTest: boolean;
  /** 前缀口径：tnet = `/api/tnet/*`（契约主通道）；bare = `/api/<domain>/*`（旁路） */
  prefix: 'tnet' | 'bare';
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

  const unwrap = (n: ts.Node): ts.Node => {
    let cur: ts.Node = n;
    while (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)
      || ts.isTypeAssertionExpression(cur) || ts.isParenthesizedExpression(cur)) {
      cur = (cur as ts.AsExpression).expression;
    }
    return cur;
  };

  const resolve = (node: ts.Node | undefined, depth = 0): string | undefined => {
    if (!node || depth > 4) return undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return resolve(node.expression, depth + 1);
    // `{ ... } as const` / `satisfies X`：常量表最常见的写法，不剥这层就整片漏掉
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) {
      return resolve(node.expression, depth + 1);
    }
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
    // `const API = { list: '/api/tnet/x' }` + `client.get(API.list)`：
    // 只认字面量标识符会漏掉这种写法（实测 30 处端点声明走这个形状，
    // 包括 `page/ruleDrafts` 这类已实现路由，漏掉会直接造成盘点失真）。
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const init = consts.get(node.expression.text);
      const obj = init ? unwrap(init) : undefined;
      if (obj && ts.isObjectLiteralExpression(obj)) {
        for (const p of obj.properties) {
          if (!ts.isPropertyAssignment(p)) continue;
          const key = ts.isIdentifier(p.name) ? p.name.text : ts.isStringLiteral(p.name) ? p.name.text : undefined;
          if (key === node.name.text) return resolve(p.initializer, depth + 1);
        }
      }
    }
    return undefined;
  };

  const out: Endpoint[] = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const push = (method: string, url: string, node: ts.Node): void => {
    if (!/\/api\//.test(url)) return;
    // 归一：① 只保留从 `/api/` 起的部分（URL 前半可能是无法还原的 base 参数，如 `{}/api/tnet/x`）；
    //       ② 连续占位 `{}{}` 合并成一个（`${base}${qs}` 这类拼接）。
    let norm = url.replace(/^[\s\S]*?(?=\/api\/)/, '').replace(/(\{\})+/, '{}');
    const bare = norm.replace(/^.*?\/api\/(tnet\/)?/, '').split('?')[0];
    // 路径部分是纯占位/空 → 动态路径（如 fetch(`/api/tnet${path}`)），进不了域级决策，
    // 计入跳过，而不是伪造一个 `{}` 域去污染决策表
    const firstSeg = bare.split('/')[0];
    if (bare === '' || bare === '{}' || firstSeg === '{}' || firstSeg === 'tnet{}') { SKIPPED_DYNAMIC += 1; return; }
    norm = norm.replace(/\$\{[^}]*\}/g, '{}').replace(/\{[^}]*\}/g, '{}');
    const prefix: 'tnet' | 'bare' = norm.includes('/api/tnet') ? 'tnet' : 'bare';
    out.push({
      method, prefix, url: norm,
      file: relative(RENDERER, path), line: lineOf(node), isTest: isTestFile(path),
    });
  };

  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const url = resolve(n.arguments[0]);
      // 口径（2026-11-29 M4-c v3）：**只要第一实参能还原出含 `/api/` 的字符串，就算端点调用**。
      // 不再要求被调者叫 `client.get` / `fetch` —— 实测漏扫都发生在这条约束上：
      //   · `fetchImpl(\`${base}/api/tnet/stock-ledger\`)`   （注入的 fetch 实现）
      //   · `httpJson(\`${API_BASE}/salesOrders\`)`           （本地包装函数，URL 在调用点）
      // 只认名字的扫描器会把这两类页面判成"零 API 调用"，进而误当成设计演示页对待。
      // base-relative：`/tnet/xxx`、`/page/xxx`（基址注入），单独记账，不混进端点表
      if (url !== undefined && /^\/(tnet|page)\//.test(url)) {
        if (isTestFile(path)) return; // 测试里的桩调用不算页面的 API 面
        let m = 'ANY';
        if (ts.isPropertyAccessExpression(callee) && HTTP_METHODS.has(callee.name.text)) m = callee.name.text.toUpperCase();
        RELATIVE_CALLS.push({ url, method: m, file: relative(RENDERER, path), line: lineOf(n) });
        return; // 不再走 /api/ 分支
      }
      if (url !== undefined && /\/api\//.test(url)) {
        let method = 'ANY'; // 无法确定方法：不进方法一致性判定，只进盘点
        if (ts.isPropertyAccessExpression(callee) && HTTP_METHODS.has(callee.name.text)) {
          method = callee.name.text.toUpperCase();
        } else {
          // fetch(url, { method }) / fetchImpl(url, { method })：方法在第二参对象里
          const opt = n.arguments[1];
          if (opt && ts.isObjectLiteralExpression(opt)) {
            for (const prop of opt.properties) {
              if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'method') {
                method = (resolve(prop.initializer) ?? 'ANY').toUpperCase();
              }
            }
          }
        }
        push(method, url, n);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * 声明面：文件内所有含 `/api/` 的字符串 / 模板字面量（**不要求**出现在调用实参里）。
 *
 * 用途：判"这个页面有没有 API 面"。有些页面把端点写在工厂函数返回的对象里
 * （`articles: (id) => \`/api/wiki/articles?id=${id}\``），调用点 `client.get(ENDPOINTS.articles(id))`
 * 的第一实参是 CallExpression，静态还原不了 —— 但这不等于该页面不接后端。
 * 注释天然不是 AST 节点，所以不会被误收（旧正则方案正是被注释里的 API 文档行污染）。
 */
function parseDeclared(path: string): Array<{ url: string; file: string; line: number }> {
  const text = readFileSync(path, 'utf-8');
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Array<{ url: string; file: string; line: number }> = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n: ts.Node): void => {
    let s: string | undefined;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) s = n.text;
    else if (ts.isTemplateExpression(n)) {
      s = n.head.text;
      for (const span of n.templateSpans) s += '{}' + span.literal.text;
    }
    if (s !== undefined && /\/api\//.test(s)) {
      out.push({ url: s.replace(/\$\{[^}]*\}/g, '{}'), file: relative(RENDERER, path), line: lineOf(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// ── 后端真相：契约 594 + handler 139 ─────────────────────────
interface ContractApi { api_id: string; kind?: string }
interface ManifestEntry { apiId: string }

function loadBackend(): { apis: Map<string, string>; handlers: Set<string> } {
  const idx = JSON.parse(readFileSync(CONTRACTS_INDEX, 'utf-8')) as { apis: ContractApi[] };
  const apis = new Map<string, string>();
  // INDEX 无 kind 字段，统一走 lib/contract-kind.ts（与网关 router.ts 同一条回退规则）
  for (const a of idx.apis) apis.set(a.api_id, contractKind(a.api_id, a.kind));
  const man = JSON.parse(readFileSync(MANIFEST, 'utf-8')) as { entries: ManifestEntry[] };
  return { apis, handlers: new Set(man.entries.map((e) => e.apiId)) };
}

/** 剥掉 `/api/tnet/` 或 `/api/` 前缀，返回域内路径。 */
function stripApi(url: string): string {
  return url.split('?')[0].replace(/^.*?\/api\/(tnet\/)?/, '');
}

/** endpoint → 可能的 apiId 候选（kebab→camel，逐段点连接）。 */
function candidates(url: string): string[] {
  const path = stripApi(url);
  const segs = path.split('/').filter(Boolean)
    .map((s) => s.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase()))
    .map((s) => (s === '{}' ? s : s));
  const out: string[] = [];
  out.push(segs.join('.'));
  // 去掉首段（page 等页面聚合层）再试
  if (segs.length > 1) out.push(segs.slice(1).join('.'));
  // 末段与倒数第二段组合（资源+动作）
  if (segs.length >= 2) out.push([segs[segs.length - 2], segs[segs.length - 1]].join('.'));
  return [...new Set(out)];
}

/** 读 `src/page/*.page.ts` 里的路由声明（`{ path: 'page/x', method: 'GET' }`），
 *  供 M4-c 决策表区分「page 端点已实现/待实现」。AST 解析，不 import（避免副作用）。 */
function readPageRoutes(): Array<{ path: string; method: string; file: string }> {
  const out: Array<{ path: string; method: string; file: string }> = [];
  let files: string[] = [];
  try { files = readdirSync(PAGE_DIR).filter((f) => f.endsWith('.page.ts')); } catch { return out; }
  for (const f of files) {
    const full = join(PAGE_DIR, f);
    const sf = ts.createSourceFile(full, readFileSync(full, 'utf-8'), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) {
        let path: string | undefined;
        let method: string | undefined;
        for (const p of n.properties) {
          if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
          if (ts.isStringLiteral(p.initializer)) {
            if (p.name.text === 'path') path = p.initializer.text;
            if (p.name.text === 'method') method = p.initializer.text;
          }
        }
        if (path && method && path.startsWith('page/')) out.push({ path, method, file: `src/page/${f}` });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

function main(): void {
  const write = process.argv.includes('--write');
  const includeTests = process.argv.includes('--include-tests');

  const files = walk(RENDERER);
  const all: Endpoint[] = [];
  for (const f of files) all.push(...parseFile(f));
  const declared = files.filter((f) => !isTestFile(f)).flatMap((f) => parseDeclared(f));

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
    const want = apis.get(m.apiId) === 'query' ? 'GET' : 'POST';
    return m.e.method !== want;
  });

  const tnetRows = rows.filter((r) => r.prefix === 'tnet');
  const bareRows = rows.filter((r) => r.prefix === 'bare');
  const pageRoutes = readPageRoutes();
  const tnetMatched = matched.filter((m) => m.e.prefix === 'tnet');
  const bareMatched = matched.filter((m) => m.e.prefix === 'bare');
  const tnetUnmatched = unmatched.filter((e) => e.prefix === 'tnet');
  const bareUnmatched = unmatched.filter((e) => e.prefix === 'bare');
  const tnetWithHandler = tnetMatched.filter((m) => m.hasHandler).length;

  console.log(`前端端点（去重，${includeTests ? '含测试' : '仅生产'}）: ${rows.length}`);
  console.log(`  ├ /api/tnet/*: ${tnetRows.length}（对上契约 ${tnetMatched.length}，其中可打 ${tnetMatched.filter((m) => m.hasHandler).length}；对不上 ${tnetUnmatched.length}）`);
  console.log(`  ├ /api/<domain>/*（裸前缀）: ${bareRows.length}（对上契约 ${bareMatched.length}，其中可打 ${bareMatched.filter((m) => m.hasHandler).length}；对不上 ${bareUnmatched.length}）`);
  console.log(`  └ 方法不一致（契约 kind 推出的 method ≠ 调用 method）: ${methodMismatch.length}`);
  console.log(`测试文件端点: ${all.length - prod.length}`);
  console.log(`page 层已实现路由（src/page/*.page.ts）: ${pageRoutes.length}`);
  console.log(`动态路径跳过（整段插值，无法归域）: ${SKIPPED_DYNAMIC}`);
  console.log(`base-relative 调用（/tnet/* 或 /page/*，基址注入，未计入端点表）: ${RELATIVE_CALLS.length} 条 / ${new Set(RELATIVE_CALLS.map((r) => r.file)).size} 文件`);
  console.log(`声明面（文件内含 /api/ 的字符串字面量，仅生产代码）: ${declared.length} 条 / ${new Set(declared.map((d) => d.file)).size} 文件`);

  // 基线自检：tnet 子集口径不得因"全前缀抓取"而漂移。
  // 口径排除 `src/dev/*`（M4-0b 联调载体，不是页面）；载体新增端点不应触发基线告警，
  // 但页面代码新增端点必须告警——否则"盘点悄悄变了"无法被发现。
  //
  // 基线版本史（扫描能力变化必须留痕，否则无法区分"代码变了"和"扫描器变了"）：
  //   v1 2026-11-29 R1：只扫 `/api/tnet/` + 字面量/模板/标识符 → 260/6/1/254
  //   v2 2026-11-29 M4-c：补 `const API = {...} as const` + `API.x` 间接引用
  //      → tnet 页面端点 260→277（+17，此前完全不可见），matched/unmatched 同比
  //   v3 2026-11-29 M4-c：口径改为「第一实参能还原含 /api/ 的字符串即算调用」，
  //      不再要求被调者叫 client/fetch（`fetchImpl(...)` / `httpJson(...)` 全漏）
  //      → tnet 页面 277→298（+21），匹配 6→8、可打 1→3；另补"声明面"供页面级判定
  const BASELINE = { v: 3, tnet: 298, tnetMatched: 8, tnetWithHandler: 3, tnetUnmatched: 290 };
  const isHarness = (f: string): boolean => /^dev\//.test(f);
  const tnetPage = tnetRows.filter((r) => !isHarness(r.file));
  const tnetPageMatched = tnetMatched.filter((m) => !isHarness(m.e.file));
  const tnetPageWithHandler = tnetPageMatched.filter((m) => m.hasHandler).length;
  const tnetPageUnmatched = tnetUnmatched.filter((e) => !isHarness(e.file));
  const drifted = tnetPage.length !== BASELINE.tnet || tnetPageMatched.length !== BASELINE.tnetMatched
    || tnetPageWithHandler !== BASELINE.tnetWithHandler || tnetPageUnmatched.length !== BASELINE.tnetUnmatched;
  const got = `${tnetPage.length}/${tnetPageMatched.length}/${tnetPageWithHandler}/${tnetPageUnmatched.length}`;
  console.log(drifted
    ? `⚠ tnet 页面基线漂移：期望 ${BASELINE.tnet}/${BASELINE.tnetMatched}/${BASELINE.tnetWithHandler}/${BASELINE.tnetUnmatched}，实得 ${got}（全量含载体为 ${tnetRows.length}/${tnetMatched.length}/${tnetWithHandler}/${tnetUnmatched.length}）`
    : `✓ tnet 页面基线未漂移：${got}（联调载体另计 ${tnetRows.length - tnetPage.length} 条）`);

  if (!write) return;

  const L: string[] = [];
  const a = (s = ''): void => void L.push(s);
  a('# M4 端点对照表（AST 生成）');
  a();
  a('> `npx tsx cloud/server/scripts/gen-endpoints.ts --write`;口径：TS AST 解析真实调用点');
  a('> 后端真相：`cloud/contracts/schemas/INDEX.json`（594）+ `handler-manifest.json`（139）');
  a('> 2026-11-29 M4-c：加入第二种前缀 `/api/<domain>/*`（无 tnet）；扫描器 v2 补 `as const` 常量表间接引用');
  a('> 基线 v3（仅页面代码，不含 `src/dev` 载体）：tnet 298 / 对上契约 8 / 可打 3 / 对不上 290');
  a('> v3 口径：第一实参能还原含 `/api/` 的字符串即算端点调用（不再只认 client/fetch 命名）');
  a();
  a('## 一、总览');
  a();
  a('| 指标 | 数值 |');
  a('|---|---|');
  a(`| 前端端点（method+url 去重，仅生产代码） | ${rows.length} |`);
  a(`| 　├ \`/api/tnet/*\`（契约主通道） | ${tnetRows.length} |`);
  a(`| 　│　├ 对上契约 apiId | ${tnetMatched.length} |`);
  a(`| 　│　│　└ 其中后端有 handler（可打） | ${tnetWithHandler} |`);
  a(`| 　│　└ 对不上契约 | ${tnetUnmatched.length} |`);
  a(`| 　└ \`/api/<domain>/*\`（裸前缀旁路） | ${bareRows.length} |`);
  a(`| 　　　├ 对上契约 apiId | ${bareMatched.length} |`);
  a(`| 　　　│　└ 其中后端有 handler（可打） | ${bareMatched.filter((m) => m.hasHandler).length} |`);
  a(`| 　　　└ 对不上契约 | ${bareUnmatched.length} |`);
  a(`| 方法不一致（会在联调时报 405/400） | ${methodMismatch.length} |`);
  a(`| 测试文件端点（已排除） | ${all.length - prod.length} |`);
  a();
  a('## 二、可端到端打通的端点（对上 apiId 且有 handler）');
  a();
  a('| 前缀 | METHOD | endpoint | apiId | 调用点 |');
  a('|---|---|---|---|---|');
  for (const m of withHandler) {
    a(`| ${m.e.prefix} | ${m.e.method} | \`${m.e.url}\` | \`${m.apiId}\` | ${m.e.file}:${m.e.line} |`);
  }
  a();
  a('## 三、对上 apiId 但后端无 handler（501，需 M2 遗留补实现）');
  a();
  a('| 前缀 | METHOD | endpoint | apiId | 调用点 |');
  a('|---|---|---|---|---|');
  for (const m of matched.filter((x) => !x.hasHandler)) {
    a(`| ${m.e.prefix} | ${m.e.method} | \`${m.e.url}\` | \`${m.apiId}\` | ${m.e.file}:${m.e.line} |`);
  }
  a();
  a('## 四、方法不一致（必须先改，否则联调必错）');
  a();
  if (methodMismatch.length === 0) a('- 无');
  for (const m of methodMismatch) {
    const kind = apis.get(m.apiId);
    a(`- \`${m.e.method} ${m.e.url}\` → apiId \`${m.apiId}\`（kind=${kind}，应为 ${kind === 'query' ? 'GET' : 'POST'}）← ${m.e.file}:${m.e.line}`);
  }
  a();
  a('## 五、对不上契约（域缺失，M4-c 域级决策对象）');
  a();
  for (const [label, list] of [['tnet', tnetUnmatched], ['bare', bareUnmatched]] as const) {
    if (list.length === 0) continue;
    const byDomain = new Map<string, number>();
    for (const e of list) {
      const d = (label === 'tnet' ? e.url.replace(/^.*\/api\/tnet\//, '') : stripApi(e.url)).split('/')[0] || '(root)';
      byDomain.set(d, (byDomain.get(d) ?? 0) + 1);
    }
    a(`### 5.${label === 'tnet' ? '1' : '2'} 前缀 \`${label}\` —— 共 ${list.length} 条 / ${byDomain.size} 域`);
    a();
    a('| 域 | 端点数 |');
    a('|---|---|');
    for (const [d, n] of [...byDomain.entries()].sort((x, y) => y[1] - x[1])) a(`| ${d} | ${n} |`);
    a();
  }
  a('<details><summary>展开逐条（含调用点）</summary>');
  a();
  for (const e of unmatched) a(`- \`${e.method} ${e.url}\`（${e.prefix}）← ${e.file}:${e.line}`);
  a();
  a('</details>');
  a();
  a('## 六、page 层已实现路由（M4-2）');
  a();
  a('> 来源：`cloud/server/src/page/*.page.ts` 的路由声明（AST 解析）');
  a();
  a('| METHOD | path | 文件 |');
  a('|---|---|---|');
  for (const r of pageRoutes) a(`| ${r.method} | \`${r.path}\` | ${r.file} |`);
  a();
  a('## 七、base-relative 调用（`/tnet/*`，基址注入，**未计入端点表**）');
  a();
  a('> `client.get(\'/tnet/complaints\')` 这类写法：基址 `/api` 由调用方注入，字面量里没有 `/api/`。');
  a('> 它证明页面在接后端，但 URL 需要拼基址才能还原 —— 计入"页面有 API 面"，不计入端点缺口统计。');
  a();
  a(`共 ${RELATIVE_CALLS.length} 条 / ${new Set(RELATIVE_CALLS.map((r) => r.file)).size} 文件：`);
  a();
  for (const r of RELATIVE_CALLS.slice(0, 80)) a(`- \`${r.method} ${r.url}\` ← ${r.file}:${r.line}`);
  if (RELATIVE_CALLS.length > 80) a(`- …另有 ${RELATIVE_CALLS.length - 80} 条`);

  writeFileSync(OUT_MD, L.join('\n'), 'utf-8');
  writeFileSync(OUT_JSON, JSON.stringify({
    total: rows.length,
    byPrefix: { tnet: tnetRows.length, bare: bareRows.length },
    matched: matched.map((m) => ({ method: m.e.method, url: m.e.url, prefix: m.e.prefix, apiId: m.apiId, hasHandler: m.hasHandler, count: m.e.count, file: m.e.file, line: m.e.line })),
    unmatched: unmatched.map((e) => ({ method: e.method, url: e.url, prefix: e.prefix, count: e.count, file: e.file, line: e.line })),
    methodMismatch: methodMismatch.map((m) => ({ method: m.e.method, url: m.e.url, prefix: m.e.prefix, apiId: m.apiId, kind: apis.get(m.apiId) })),
    pageRoutes,
    declared,
    relativeCalls: RELATIVE_CALLS,
  }, null, 1), 'utf-8');
  console.log(`✓ 已写 ${relative(ROOT, OUT_MD)} 与 .json`);
}

main();
