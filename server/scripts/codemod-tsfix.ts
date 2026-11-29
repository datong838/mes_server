#!/usr/bin/env tsx
/**
 * codemod-tsfix.ts —— 由 tsc 诊断驱动的定点修复器（异步化收尾用）。
 *
 * 异步化会连锁：接口改 Promise 后，实现要 async、调用点要 await、外层函数要 async、
 * 导出类型要 Promise、测试也要 await。逐个手改 170+ 处必然漏，所以让编译器指路：
 *
 *   tsc → 读诊断 → 按错误码定点改 → 再 tsc → 迭代到收敛
 *
 * 支持的诊断：
 *   TS1308  await 不在 async 函数内   → 给最近的外层函数加 async，并把显式返回类型包成 Promise<>
 *   TS2339  在 Promise 上取属性       → 把该属性访问的接收者包成 (await ...)
 *   TS2345  参数类型不匹配            → 若该参数是 Promise 表达式，包成 await
 *   TS2322/TS2739 返回类型不匹配      → 若外层函数已 async 且返回类型非 Promise，包成 Promise<>
 *
 * 只改诊断指向的位置，不做全文件重写；同一位置不重复改。
 *
 * 用法：tsx scripts/codemod-tsfix.ts /tmp/tsc.txt [--dry]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

interface Diag { file: string; line: number; col: number; code: number; message: string }

interface Edit { start: number; end: number; text: string; kind: string }

function parseDiag(text: string): Diag[] {
  const out: Diag[] = [];
  const re = /^(.+?)\((\d+),(\d+)\): error TS(\d+): (.*)$/;
  for (const line of text.split('\n')) {
    const m = re.exec(line.trim());
    if (!m) continue;
    out.push({ file: m[1], line: Number(m[2]), col: Number(m[3]), code: Number(m[4]), message: m[5] });
  }
  return out;
}

/** 最深包含该位置的节点。 */
function nodeAt(sf: ts.SourceFile, pos: number): ts.Node {
  let best: ts.Node = sf;
  const visit = (n: ts.Node): void => {
    if (pos < n.getStart(sf) || pos > n.getEnd()) return;
    best = n;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return best;
}

type FnNode = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.ConstructorDeclaration;

function isFn(n: ts.Node): n is FnNode {
  return (
    ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) || ts.isConstructorDeclaration(n)
  );
}

function enclosingFn(n: ts.Node): FnNode | undefined {
  let cur: ts.Node | undefined = n;
  while (cur) {
    if (isFn(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function isAsync(fn: FnNode): boolean {
  return (ts.getModifiers(fn as ts.HasModifiers) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
}

function hasPromiseType(fn: FnNode): boolean {
  const t = (fn as ts.SignatureDeclaration).type;
  if (!t) return false;
  return /^(Promise|Thenable)</.test(t.getText().replace(/\s+/g, ''));
}

/** 给函数加 async + 返回类型包 Promise。返回 0~2 个 edit。 */
function asyncifyEdit(sf: ts.SourceFile, fn: FnNode): Edit[] {
  if (isAsync(fn)) return [];
  const edits: Edit[] = [];
  if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
    edits.push({ start: fn.getStart(sf), end: fn.getStart(sf), text: 'async ', kind: 'arrow-async' });
  } else {
    const mods = ts.getModifiers(fn as ts.HasModifiers) ?? [];
    const at = mods.length > 0 ? mods[mods.length - 1].getEnd() : fn.getStart(sf);
    edits.push({ start: at, end: at, text: ' async', kind: 'fn-async' });
  }
  const type = (fn as ts.SignatureDeclaration).type;
  if (type && !hasPromiseType(fn)) {
    edits.push({ start: type.getStart(sf), end: type.getEnd(), text: `Promise<${type.getText(sf)}>`, kind: 'ret-promise' });
  }
  return edits;
}

function main(): number {
  const arg = process.argv[2];
  const dry = process.argv.includes('--dry');
  if (!arg) {
    console.error('用法：tsx scripts/codemod-tsfix.ts <tsc 输出文件> [--dry]');
    return 2;
  }
  const diags = parseDiag(readFileSync(arg, 'utf8'));
  if (diags.length === 0) {
    console.log('诊断为空，无事可做。');
    return 0;
  }

  const byFile = new Map<string, Diag[]>();
  for (const d of diags) {
    const abs = resolve(d.file);
    byFile.set(abs, (byFile.get(abs) ?? []).concat(d));
  }

  let touched = 0;
  let applied = 0;
  for (const [file, list] of byFile) {
    const text = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const edits: Edit[] = [];
    const seen = new Set<string>();

    const push = (e: Edit): void => {
      const key = `${e.start}:${e.end}:${e.text}`;
      if (seen.has(key)) return;
      seen.add(key);
      edits.push(e);
    };

    for (const d of list) {
      const pos = sf.getPositionOfLineAndCharacter(d.line - 1, d.col - 1);
      const node = nodeAt(sf, pos);

      if (d.code === 1308) {
        const fn = enclosingFn(node);
        if (!fn) continue;
        for (const e of asyncifyEdit(sf, fn)) push(e);
        continue;
      }

      if (d.code === 2339) {
        // 错误落在属性名上：把接收者包成 (await ...)
        const target = ts.isPropertyAccessExpression(node) ? node
          : ts.isPropertyAccessExpression(node.parent) ? node.parent : undefined;
        if (!target) continue;
        const recv = target.expression;
        push({ start: recv.getStart(sf), end: recv.getStart(sf), text: '(await ', kind: 'await-open' });
        push({ start: recv.getEnd(), end: recv.getEnd(), text: ')', kind: 'await-close' });
        continue;
      }

      if (d.code === 2345) {
        // 错误落在实参上：包成 (await arg)
        const call = ts.isCallExpression(node.parent) ? node.parent
          : ts.isCallExpression(node.parent?.parent) ? node.parent.parent : undefined;
        if (!call) continue;
        const argNode = call.arguments.find((a) => pos >= a.getStart(sf) && pos <= a.getEnd());
        if (!argNode) continue;
        push({ start: argNode.getStart(sf), end: argNode.getStart(sf), text: '(await ', kind: 'arg-await-open' });
        push({ start: argNode.getEnd(), end: argNode.getEnd(), text: ')', kind: 'arg-await-close' });
        continue;
      }

      if (d.code === 2322 || d.code === 2739) {
        const fn = enclosingFn(node);
        if (!fn || !isAsync(fn)) continue;
        const type = (fn as ts.SignatureDeclaration).type;
        if (!type || hasPromiseType(fn)) continue;
        push({ start: type.getStart(sf), end: type.getEnd(), text: `Promise<${type.getText(sf)}>`, kind: 'ret-promise-2322' });
        continue;
      }
    }

    if (edits.length === 0) continue;
    // 同行同位置的多处插入需要稳定顺序：按 start 升序，再按 end 升序；写回时从后往前
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    let out = text;
    for (let i = edits.length - 1; i >= 0; i -= 1) {
      const e = edits[i];
      out = out.slice(0, e.start) + e.text + out.slice(e.end);
    }
    applied += edits.length;
    touched += 1;
    if (dry) {
      console.log(`~ ${file.split('/server/')[1]}: 将改 ${edits.length} 处（${[...new Set(edits.map((e) => e.kind))].join(',')}）`);
    } else {
      writeFileSync(file, out, 'utf8');
      console.log(`✓ ${file.split('/server/')[1]}: 改 ${edits.length} 处`);
    }
  }

  console.log(`\n${dry ? '将改' : '已改'} ${touched} 个文件 / ${applied} 处。请再跑一次 tsc 迭代。`);
  return 0;
}

process.exit(main());
