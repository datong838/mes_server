#!/usr/bin/env tsx
/**
 * gen-handler-manifest.ts —— 为 139 个 handler 识别主入口 + 调用协议（M2 收口改造版）。
 *
 * 为什么需要：实测 139 个 handler 的导出命名**不统一**，且**入口形态各异**：
 *   direct            fn(input) → Result
 *   with-deps         fn(input, deps) → Result       （deps 是第二参）
 *   factory           fn(deps) → handler             （工厂返回函数）
 *   factory-instance  fn(deps) → 类实例(.handle)      （工厂返回实例）
 *   factory-object    fn(deps) → 装配对象             （工厂返回 {repo|service|deps}）
 *
 * 2026-11-29 收口教训：原版只按导出名评分 + 单参名猜 kind，实测 39/136 行为不对。
 * 本版改用 **TypeScript AST** 判三件事：
 *   1. 参数个数（arity）—— >=2 说明 deps 是外置第二参
 *   2. 顶层 return 形态 —— new / 对象字面量 / 箭头函数 / 值
 *   3. **deps 类型里是否有必填属性** —— 有则 M2 无库可注入，标 needsRepository
 *
 * needsRepository=true 的 handler：M2 阶段显性返 501 NEEDS_REPOSITORY（不假装成功），
 * M3 接 pg 后按同一 invoke 协议注入真 repo 即翻绿。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

interface Candidate { name: string; score: number }

type Invoke = 'direct' | 'with-deps' | 'factory' | 'factory-instance' | 'factory-object';

interface ManifestEntry {
  apiId: string;
  file: string;
  entry: string | null;
  /** 兼容字段：与 invoke 对应（direct / factory / instance）。 */
  kind: 'direct' | 'factory' | 'instance';
  /** 调用协议（AST 判定）。 */
  invoke: Invoke;
  /** deps 类型是否有必填属性 —— **仅为静态线索**，不等于需要外部注入（工厂常有默认值）。 */
  depsLooksRequired: boolean;
  /** 实测确认必须外部注入（来自 needs-repository.json，非静态推断）。 */
  needsRepository: boolean;
  /** deps 类型名（可读性 + M3 注入时的线索）。 */
  depsType: string | null;
  /** deps 必填属性名（M3 注入清单）。 */
  requiredDeps: string[];
  arity: number;
  confidence: 'high' | 'medium' | 'needsReview';
  candidates: Candidate[];
  resultShape: 'result-union' | 'ok-result' | 'http-envelope' | 'unknown';
}

interface EntryAnalysis {
  arity: number;
  paramTypes: Array<string | null>;
  returnKind: 'new' | 'object' | 'function' | 'value';
}

/** 扫文件里所有 interface / type 字面量，产出 类型名 → 必填属性名[]。 */
function requiredPropsOf(sf: ts.SourceFile): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const collect = (members: ts.NodeArray<ts.TypeElement>): string[] => {
    const req: string[] = [];
    for (const m of members) {
      if (ts.isPropertySignature(m) && m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) {
        if (!m.questionToken) req.push(m.name.text);
      }
    }
    return req;
  };
  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt)) map.set(stmt.name.text, collect(stmt.members));
    if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
      map.set(stmt.name.text, collect(stmt.type.members));
    }
  }
  return map;
}

/** 找 entry 定义，拿参数类型与顶层 return 形态。 */
function analyzeEntry(sf: ts.SourceFile, name: string): EntryAnalysis | null {
  let result: EntryAnalysis | null = null;

  const inspect = (fn: ts.SignatureDeclarationBase, body: ts.ConciseBody | undefined): void => {
    const paramTypes = fn.parameters.map((p) => (p.type ? p.type.getText(sf) : null));
    let returnKind: EntryAnalysis['returnKind'] = 'value';
    if (body) {
      const stmts: ts.Node[] = ts.isBlock(body) ? [...body.statements] : [];
      const ret = stmts.find(ts.isReturnStatement) as ts.ReturnStatement | undefined;
      if (ret?.expression) {
        const e = ret.expression;
        if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) returnKind = 'function';
        else if (ts.isNewExpression(e)) returnKind = 'new';
        else if (ts.isObjectLiteralExpression(e)) returnKind = 'object';
        else if (ts.isParenthesizedExpression(e)) {
          if (ts.isArrowFunction(e.expression) || ts.isFunctionExpression(e.expression)) returnKind = 'function';
          else if (ts.isNewExpression(e.expression)) returnKind = 'new';
          else if (ts.isObjectLiteralExpression(e.expression)) returnKind = 'object';
        }
      }
      if (ts.isBlock(body) && !ret) {
        // 没有 return（如 openInspection 里 return createXxxHandler(options)(rawBody) 是有的）
        returnKind = 'value';
      }
    } else if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
      // 箭头简写：() => ({...}) 之类
      const e = fn.body;
      if (ts.isParenthesizedExpression(e) && ts.isObjectLiteralExpression(e.expression)) returnKind = 'object';
      if (ts.isNewExpression(e)) returnKind = 'new';
      if (ts.isArrowFunction(e)) returnKind = 'function';
    }
    result = { arity: fn.parameters.length, paramTypes, returnKind };
  };

  const visit = (node: ts.Node): void => {
    if (result) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      inspect(node, node.body);
      return;
    }
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) {
          const init = d.initializer;
          if (ts.isArrowFunction(init)) { inspect(init, init.body); return; }
          if (ts.isFunctionExpression(init)) { inspect(init, init.body); return; }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return result;
}

/** 从类型文本里取类型名（`SubmitDraftDeps` / `Pick<X,'a'>` → 取首个标识符）。 */
function typeNameOf(text: string | null): string | null {
  if (!text) return null;
  const m = /^[A-Za-z_][A-Za-z0-9_]*$/.exec(text.trim());
  return m ? m[0] : null;
}

function walk(dir: string, acc: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules' || n.startsWith('.')) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (n.endsWith('.handler.ts')) acc.push(p);
  }
  return acc;
}

const EXPORT_RE = /^export (?:async )?(?:function|const) ([A-Za-z0-9_]+)/gm;

function candidatesOf(src: string, apiId: string): Candidate[] {
  const action = apiId.split('.').pop() ?? '';
  const actionCamel = action.charAt(0).toLowerCase() + action.slice(1);
  const all: string[] = [];
  for (const m of src.matchAll(EXPORT_RE)) all.push(m[1]);

  const out: Candidate[] = [];
  for (const name of all) {
    if (/^[A-Z0-9_]+$/.test(name)) continue;
    if (/(Error|ErrorCode|Schema|_RE|RE)$/.test(name)) continue;
    if (/^SCHEMA|^COMMAND|^MAINTENANCE/.test(name)) continue;
    if (/^create(InMemory|Default|Dependency)/.test(name)) continue;
    if (/^(parse|validate|format|is|assert|hash|compute|reset|get[A-Z]|set[A-Z]|clear|fingerprint|digest|bump|stable)/.test(name)) continue;
    let score = 0;
    if (/^handle[A-Z]/.test(name)) score = 130;                 // 执行入口
    else if (name === actionCamel) score = 125;                 // 与 api 动作同名
    // 2026-11-29 实测事故：createXxxHandler（校验+编排的**真正入口**）曾被降权到 60，
    // 输给同文件的 createXxxService（内部服务，收已校验请求，90 分）→ 接线后 500。
    // Handler 应高于一般 create*；内部 Service 降权（它假定入参已校验）。
    else if (/^create[A-Z].*Handler$/.test(name)) score = 120;
    else if (/Handler$/.test(name)) score = 100;
    else if (/Service$/.test(name)) score = 40;
    else if (/^create[A-Z]/.test(name)) score = 90;
    else if (/^[a-z][A-Za-z0-9]*$/.test(name)) score = 50;
    if (score > 0) out.push({ name, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

function shapeOf(src: string): ManifestEntry['resultShape'] {
  if (/\{\s*status:\s*(?:400|401|403|404|409|422|500)\s*,\s*(?:body|error)/.test(src)) return 'http-envelope';
  if (/Result<[^>]*,\s*[A-Za-z]/.test(src) || /ok:\s*false;\s*readonly error/.test(src)) {
    return /ok:\s*true;\s*readonly value/.test(src) ? 'result-union' : 'ok-result';
  }
  if (/ok:\s*true;\s*readonly (result|value)/.test(src)) return 'ok-result';
  if (/readonly ok:\s*boolean/.test(src)) return 'result-union';
  return 'unknown';
}

function main(): void {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string): string => {
    const i = args.indexOf(k);
    return i >= 0 && args[i + 1] ? args[i + 1] : d;
  };
  const srcDir = opt('--src', './src');
  const out = opt('--out', './src/http/handler-manifest.json');
  const needsRepoOut = opt('--needs-repo-out', './src/http/needs-repository.json');

  const entries: ManifestEntry[] = [];
  for (const file of walk(srcDir).sort()) {
    const apiId = file.split('/').pop()!.replace('.handler.ts', '');
    const src = readFileSync(file, 'utf8');
    const cands = candidatesOf(src, apiId);

    let entry: string | null = null;
    let confidence: ManifestEntry['confidence'] = 'needsReview';
    if (cands.length > 0) {
      entry = cands[0].name;
      const top = cands[0].score;
      const second = cands[1]?.score ?? 0;
      if (top >= 100) confidence = 'high';
      else if (top >= 80 || (top >= 50 && second < top)) confidence = 'medium';
      else confidence = 'needsReview';
    }

    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const requiredProps = requiredPropsOf(sf);
    const analysis = entry ? analyzeEntry(sf, entry) : null;

    let invoke: Invoke = 'direct';
    let depsType: string | null = null;
    let requiredDeps: string[] = [];
    if (analysis) {
      // deps 位置：二参取第 2 参，否则取第 1 参
      const depsIdx = analysis.arity >= 2 ? 1 : 0;
      depsType = typeNameOf(analysis.paramTypes[depsIdx] ?? null);
      if (depsType && requiredProps.has(depsType)) requiredDeps = requiredProps.get(depsType)!.slice();

      if (analysis.arity >= 2) invoke = 'with-deps';
      else if (analysis.returnKind === 'new') invoke = 'factory-instance';
      else if (analysis.returnKind === 'object') {
        // 对象字面量：若文件里是 HTTP 信封写法则是 direct（返回结果本身）
        invoke = shapeOf(src) === 'http-envelope' ? 'direct' : 'factory-object';
      } else if (analysis.returnKind === 'function') invoke = 'factory';
      else invoke = 'direct';
    }

    const kind: ManifestEntry['kind'] = invoke === 'direct' ? 'direct'
      : (invoke === 'factory-instance' || invoke === 'factory-object') ? 'instance' : 'factory';

    entries.push({
      apiId, file: file.replace(/^\.\//, ''), entry, kind, invoke,
      depsLooksRequired: requiredDeps.length > 0,
      // 判据（2026-11-29 收口定版）两条任一即需接库：
      //   ① 非 direct + deps 类型有必填属性（M2 无库注入；最小 body 打得 400 会误判，
      //      因校验先失败挡住 deps.repo 访问——master.department 第 388 行实测必炸）
      //   ② 工厂产物不是 handler（factory-instance 类实例 / factory-object 装配体）：
      //      产物没有统一执行入口，取 .handle/.execute 属猜测，统一留到 M3 按 depsType 装配
      needsRepository: (invoke !== 'direct' && requiredDeps.length > 0)
        || invoke === 'factory-instance' || invoke === 'factory-object',
      depsType, requiredDeps, arity: analysis?.arity ?? 0,
      confidence, candidates: cands.slice(0, 4), resultShape: shapeOf(src),
    });
  }

  const byConf = {
    high: entries.filter((e) => e.confidence === 'high').length,
    medium: entries.filter((e) => e.confidence === 'medium').length,
    needsReview: entries.filter((e) => e.confidence === 'needsReview').length,
  };
  const byInvoke: Record<string, number> = {};
  for (const e of entries) byInvoke[e.invoke] = (byInvoke[e.invoke] ?? 0) + 1;
  const needsRepo = entries.filter((e) => e.needsRepository);
  const looksButRuns = entries.filter((e) => e.depsLooksRequired && !e.needsRepository && e.invoke !== 'direct');

  writeFileSync(out, JSON.stringify({
    generated_by: 'scripts/gen-handler-manifest.ts',
    total: entries.length,
    by_confidence: byConf,
    by_invoke: byInvoke,
    needs_repository: needsRepo.length,
    entries,
  }, null, 2) + '\n', 'utf8');

  // 同步产出「需接库」清单（M3 接库工作单 + 门禁断言依据）。
  writeFileSync(needsRepoOut, JSON.stringify({
    note: '由 scripts/gen-handler-manifest.ts 依据「非 direct 形态 + deps 类型含必填属性」生成。M2 无持久化库，这些 handler 不注册，HTTP 层返 501 NEEDS_REPOSITORY。M3 接 pg 时按 depsType/requiredDeps 注入真 repo 即翻绿。',
    generated_from: 'handler-manifest.json',
    count: needsRepo.length,
    ids: needsRepo.map((e) => e.apiId).sort(),
    by_deps: needsRepo.map((e) => ({ apiId: e.apiId, invoke: e.invoke, depsType: e.depsType, requiredDeps: e.requiredDeps })),
  }, null, 2) + '\n', 'utf8');

  console.log(`✓ handler-manifest.json：${entries.length} 个  high=${byConf.high} medium=${byConf.medium} needsReview=${byConf.needsReview}`);
  console.log(`  invoke 分布：${JSON.stringify(byInvoke)}`);
  console.log(`  needsRepository（非 direct + deps 必填）：${needsRepo.length} / 静态线索命中 ${entries.filter((e) => e.depsLooksRequired).length}`);
  for (const e of needsRepo) console.log(`   ⊘ ${e.apiId}  invoke=${e.invoke}  deps=${e.depsType} 必填=[${e.requiredDeps.join(',')}]`);
  if (looksButRuns.length > 0) {
    console.log(`  ~ ${looksButRuns.length} 条 deps 有必填但形态可自给（direct），未标 needsRepository`);
  }
  console.log(`✓ ${needsRepoOut}：${needsRepo.length} 条需接库`);
  for (const e of entries.filter((x) => x.confidence === 'needsReview')) {
    console.log(`  ? ${e.apiId} → ${e.entry ?? '(none)'}  候选: ${e.candidates.map((c) => `${c.name}(${c.score})`).join(', ') || '空'}`);
  }
}

main();
