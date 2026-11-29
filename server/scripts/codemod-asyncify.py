#!/usr/bin/env python3
"""codemod-asyncify.py —— repo 端口异步化改造器（M3 步 4 根因产物）。

背景：43 条需接库 api 中 18 个的 repo 接口是同步签名，且调用点没有 await。
PG 无法同步返回，必须异步化。逐个手改易漏、易假成功，所以用审计脚本产出的
工作单（scripts/out/sync-repo-worklist.json）驱动机械化改造，再由 tsc 与
既有测试做验收（纯重构，断言不得改）。

改四类位置：
  1. 接口方法返回类型      `m(...): T;`            → `Promise<T>`
  2. 内存实现方法          `m(...): T {`           → `async m(...): Promise<T> {`
  3. 调用点                `repo.m(`               → `await repo.m(`
                            `!repo.m(`              → `!await repo.m(`（保持语义，见下）
  4. handler 类型与二参入口 `(rawBody) => R`        → `async ... Promise<R>`

关于 `!` ：`!await f()` 与 `!(await f())` 等价（一元运算符右结合），
故不必重排括号；行内替换即可，tsc 会验证语法与类型。

用法（在 cloud/server 下）：
  python3 scripts/codemod-asyncify.py --only transport.route.createDraft --dry
  python3 scripts/codemod-asyncify.py --only <apiId>
  python3 scripts/codemod-asyncify.py --all --dry
"""
from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from pathlib import Path

SERVER = Path(__file__).resolve().parent.parent
WORKLIST = SERVER / 'scripts' / 'out' / 'sync-repo-worklist.json'

# 允许出现 repo 调用的接收者。宁窄勿宽：`drafts.get(...)` 这类 Map 调用
# 与 repo 方法同名，宽匹配会把 Map.get 也 await 掉。
# 这些文件里 repo 的绑定风格不统一（repo / store / repository / this.repository /
# deps.repo / options.repo），逐个收全，实测 18 个文件只有这几种。
RECEIVERS = (
    r'(?:this\.)?(?:repo|store|repository)'
    r'|deps\.(?:repo|store|repository)'
    r'|options\.(?:repo|store|repository)'
)

IFACE_RE = re.compile(r'^\s*(?:export\s+)?interface\s+\w+[^{]*\{')
METHOD_SIG_RE = re.compile(r'^(\s+)(\w+)\((.*)\)\s*:\s*(.+?);\s*$')
MODS = r'(?:public|private|protected|static|readonly)'
IMPL_SIG_RE = re.compile(rf'^(\s+)((?:{MODS}\s+)*)(\w+)\((.*)\)\s*:\s*(.+?)\s*\{{\s*$')
HANDLER_TYPE_RE = re.compile(r'^(export\s+type\s+\w+Handler\s*=\s*\(([^)]*)\)\s*=>\s*)(\w+)(;\s*)$')
ARROW_RE = re.compile(r'^(\s*return\s+)\((rawBody[^)]*)\)\s*:\s*(\w+)\s*=>\s*\{\s*$')
ARROW_NO_RET_RE = re.compile(r'^(\s*return\s+)\((rawBody[^)]*)\)\s*=>\s*\{\s*$')
TWO_ARG_RE = re.compile(
    r'^(export\s+)function\s+(\w+)\(\s*rawBody:\s*unknown,\s*options:\s*(\w+),?\s*\)\s*:\s*(\w+)\s*\{\s*$'
)


def promise_of(ret: str) -> str:
    ret = ret.strip()
    return ret if re.match(r'^(Promise|Thenable)<', ret) else f'Promise<{ret}>'


def transform(text: str, sync_names: set[str]) -> str:
    lines = text.split('\n')
    out: list[str] = []
    depth_in_iface = 0  # 接口体内的花括号深度（0 表示不在接口内）

    for line in lines:
        # ── 接口内 ───────────────────────────────────────────
        if IFACE_RE.match(line):
            depth_in_iface = 1
            out.append(line)
            continue
        if depth_in_iface > 0:
            stripped = line.strip()
            m = METHOD_SIG_RE.match(line)
            if m and m.group(2) in sync_names:
                indent, name, args, ret = m.groups()
                line = f'{indent}{name}({args}): {promise_of(ret)};'
            depth_in_iface += line.count('{') - line.count('}')
            if depth_in_iface < 0:
                depth_in_iface = 0
            out.append(line)
            continue

        # ── handler 类型别名 ────────────────────────────────
        m = HANDLER_TYPE_RE.match(line)
        if m:
            line = f'{m.group(1)}Promise<{m.group(3)}>{m.group(4)}'
            out.append(line)
            continue

        # ── handler 返回的箭头函数 ──────────────────────────
        m = ARROW_RE.match(line)
        if m:
            line = f'{m.group(1)}async ({m.group(2)}): Promise<{m.group(3)}> => {{'
            out.append(line)
            continue
        m = ARROW_NO_RET_RE.match(line)
        if m:
            line = f'{m.group(1)}async ({m.group(2)}) => {{'
            out.append(line)
            continue

        # ── 二参入口（openInspection(rawBody, options) 形态）──
        m = TWO_ARG_RE.match(line)
        if m:
            line = f'{m.group(1)}async function {m.group(2)}(rawBody: unknown, options: {m.group(3)}): Promise<{m.group(4)}> {{'
            out.append(line)
            continue

        # ── 内存实现方法 ───────────────────────────────────
        m = IMPL_SIG_RE.match(line)
        if m and m.group(3) in sync_names and 'async ' not in line and 'await ' not in line:
            indent, mods, name, args, ret = m.groups()
            line = f'{indent}{mods}async {name}({args}): {promise_of(ret)} {{'
            out.append(line)
            continue

        # ── 调用点 ─────────────────────────────────────────
        for name in sync_names:
            esc = re.escape(name)
            # 已 await 的不动；先处理取反以保持语义
            line = re.sub(rf'!(?=\s*(?:{RECEIVERS})\.{esc}\s*\()', '!await ', line)
            line = re.sub(rf'(?<!await\s)(?<![\w.])(?P<recv>{RECEIVERS})\.{esc}\s*\(', rf'await \g<recv>.{name}(', line)

        out.append(line)

    return '\n'.join(out)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--only', action='append', default=[], help='只处理指定 apiId（可重复）')
    ap.add_argument('--all', action='store_true', help='处理工作单里全部 api')
    ap.add_argument('--dry', action='store_true', help='只打印 diff，不写文件')
    args = ap.parse_args()

    data = json.loads(WORKLIST.read_text(encoding='utf-8'))
    targets = [a for a in data['apis'] if a['syncMethods']]
    if args.only:
        targets = [a for a in targets if a['apiId'] in set(args.only)]
    elif not args.all:
        print('需指定 --only <apiId> 或 --all（默认不动作，避免误改）', file=sys.stderr)
        return 2

    if not targets:
        print('没有待改的 api（工作单里 syncMethods 均为空）。')
        return 0

    changed = 0
    for a in targets:
        path = SERVER / a['file']
        before = path.read_text(encoding='utf-8')
        names = {m['method'] for m in a['syncMethods']}
        after = transform(before, names)
        if after == before:
            print(f'~ {a["apiId"]}: 无文本变化（可能全是多行签名，需手工）')
            continue
        changed += 1
        if args.dry:
            diff = difflib.unified_diff(
                before.split('\n'), after.split('\n'),
                fromfile=a['file'], tofile=a['file'] + ' (after)', lineterm='', n=1,
            )
            print('\n'.join(list(diff)[:60]))
            print(f'--- {a["apiId"]}: 以上为 diff 前 60 行 ---\n')
        else:
            path.write_text(after, encoding='utf-8')
            print(f'✓ {a["apiId"]}: 已改 {a["file"]}（{len(names)} 个方法名）')

    print(f'\n{"将改" if args.dry else "已改"} {changed} / {len(targets)} 个 api。改完必须跑：tsc → 该模块测试 → 全量。')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
