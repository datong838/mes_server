#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""全列导入器（第 1 批）：老库 CSV → JSONL（一列不丢）

用途：验证「新数据层 100% 承接老维度」。产出 JSONL，由 load_full.ts 写入 records_data。
与现有 `legacy.<表>`（只存部分列）不同，本器输出 `legacy.full.<表>` 且 doc 含**老表全部列**。

用法：
  python3 load_full.py khddnr                 # 单表
  python3 load_full.py khddnr xsfhdnr ...     # 多表
  python3 load_full.py --all-empty            # 只处理 72 张空表（结构验证）

设计要点（都是为了"不丢"）：
  1. doc 的键 = 老列名原样（不做语义改名；改名属视图层）
  2. 类型按 columns.csv 的 data_type 转：数值→number、日期→原样字符串、bit→bool、其余→字符串
  3. 空串/全空格 → null（老库用空格填充，不转就会被当成有效值）
  4. 每行带 `_source` = "<表>#<文件>#<行号>"，任何一条都能追回原始 CSV
  5. key = 老表主键拼接（读 primary_keys.csv），无主键时用行号

重跑语义（源头 CSV 更新后直接重跑，结果覆盖上一批）：
  6. 单表：`load_full.py khddnr` 只重写 khddnr.jsonl（覆盖，不追加）
  7. `--all`：重写全部 182 张；**源数据里已消失的表会被置成空文件**（而不是跳过），
     否则旧 jsonl 残留、随后被 load_full.mjs 当成有效数据导回库
  8. **执行顺序必须是** `load_full.py` → `gen_empty_schema.py` → `load_full.mjs`：
     空表的 jsonl 里放的是 gen_empty_schema.py 产的**结构记录**（legacy.schema.*），
     load_full.py 若对空表也写文件会把它覆盖成 0 字节（本脚本已改成"无数据行不替换"来防这个）
  9. `--all-empty` 只补 72 张空表的结构记录，不清目录、不覆盖有数据的表

🐞 踩坑记录（2026-12-01，两条都是真丢数据之后写下来的）

  【坑 1】不要在这个脚本里批量删文件
    最初的设计是"`--all` 先清空 _jsonl 目录再重建"。实际执行时被环境的删除护栏拦下
    （SAFE_DELETE_BULK_CONFIRM_REQUIRED，阈值 50/轮），删到第 50 个文件时**脚本被中断**，
    目录从 185 个 jsonl 变成 136 个 —— 上一批产物被删残，且脚本没有回滚。
    教训：**覆盖靠"写"，不靠"删"**。现在的做法是逐表覆盖写 + 对源表已消失的表写空文件，
    全程不删任何文件；要彻底清理请人工处理，不要交给脚本。

  【坑 2】空表的结构记录会被本脚本覆盖成 0 字节
    `_jsonl/` 里同名文件有**两个生产者**：本脚本（有数据的表 → legacy.full.*）和
    gen_empty_schema.py（空表 → legacy.schema.*）。原来直接 `open(out_path,'w')`，
    对空表写完 0 行就关闭，把结构记录清空了，而且**不报错**：
    库总行数 1,391,100 → 1,391,028，`legacy.schema.*` 从 72 张变 0 张。
    现在的做法：先写 `<表>.jsonl.tmp`，`n > 0` 才 `os.replace` 替换正式文件；
    `n == 0` 时保留原文件、把 tmp 改名成 `.empty` 留痕。
    （自测方法：`grep -l "legacy.schema." _jsonl/*.jsonl | wc -l` 跑前跑后都应是 72）
"""
import csv, json, os, sys, re, glob, collections

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../..'))
DATA = os.path.join(ROOT, 'docs/dbmodule/旭德MES解析/线上数据/数据')
META = os.path.join(ROOT, 'docs/dbmodule/旭德MES解析/MES数据库解析/数据导出')
OUT = os.path.join(os.path.dirname(__file__), '_jsonl')

NUM_T = {'int', 'bigint', 'smallint', 'tinyint', 'decimal', 'numeric', 'float', 'real', 'money', 'smallmoney'}
DATE_T = {'datetime', 'date', 'smalldatetime', 'timestamp', 'datetime2'}
BOOL_T = {'bit'}


def load_columns():
    per = collections.defaultdict(dict)
    with open(os.path.join(META, 'columns.csv'), encoding='utf-8-sig') as f:
        for r in csv.DictReader(f):
            per[r['table_name']][r['column_name']] = r['data_type'].lower()
    return per


def load_pks():
    pk = collections.defaultdict(list)
    with open(os.path.join(META, 'primary_keys.csv'), encoding='utf-8-sig') as f:
        for r in csv.DictReader(f):
            pk[r['table_name']].append((int(r['key_ordinal']), r['column_name']))
    return {t: [c for _, c in sorted(v)] for t, v in pk.items()}


def files_for(table):
    fs = sorted(glob.glob(os.path.join(DATA, f'{table}-*.csv')))
    single = os.path.join(DATA, f'{table}.csv')
    if os.path.exists(single):
        fs = [single] + fs
    return fs


def conv(v, t):
    v = (v or '').strip()
    if v == '':
        return None
    if t in NUM_T:
        try:
            return int(v) if re.fullmatch(r'-?\d+', v) else float(v)
        except ValueError:
            return v
    if t in BOOL_T:
        return v not in ('0', 'False', 'false')
    return v  # 日期保留原样字符串：老库 "2023-01-31 0:00:00" 这种格式，转 Date 会引入时区歧义


def main(tables, truncate_missing=False):
    cols, pks = load_columns(), load_pks()
    os.makedirs(OUT, exist_ok=True)
    report = []
    for t in tables:
        fs = files_for(t)
        out_path = os.path.join(OUT, f'{t}.jsonl')
        if not fs:
            report.append((t, 0, 0, 0, 'no file'))
            if truncate_missing:
                # 源数据里这张表已经没有了 → **覆盖成空文件**（不是跳过、也不是删文件）。
                # 跳过会让上一批的旧 jsonl 留下来，随后被 load_full.mjs 当成有效数据导回库；
                # 置空则导入时先 delete 再插 0 行，库里也随之清空 —— 语义就是"源没了，库也没了"。
                with open(out_path, 'w', encoding='utf-8'):
                    pass
                report[-1] = (t, 0, 0, 0, 'no file → 已置空')
            continue
        expect = len(cols.get(t, {}))
        n = 0
        widths = collections.Counter()
        # 先写临时文件，**有数据行才替换**正式文件：
        # 空表的 <t>.jsonl 里放的是 gen_empty_schema.py 产的结构记录（legacy.schema.<t>），
        # 直接 'w' 打开会把它覆盖成 0 字节 → 结构记录全丢（实测踩过，72 张全归零）。
        tmp_path = out_path + '.tmp'
        with open(tmp_path, 'w', encoding='utf-8') as out:
            for p in fs:
                with open(p, encoding='utf-8-sig', errors='replace', newline='') as f:
                    rd = csv.DictReader(f)
                    hdr = [h.strip() for h in (rd.fieldnames or [])]
                    pk = [c for c in pks.get(t, []) if c in hdr]
                    for i, row in enumerate(rd, 1):
                        doc = {}
                        for c in hdr:
                            if not c:
                                continue
                            doc[c] = conv(row.get(c), cols.get(t, {}).get(c, 'varchar'))
                        doc['_source'] = f"{t}#{os.path.basename(p)}#{i}"
                        if pk:
                            k = '#'.join(str(row.get(c) or '').strip() for c in pk)
                        else:
                            k = f"{os.path.basename(p)}#{i}"
                        rec = {'kind': f'legacy.full.{t}', 'key': k or f"{os.path.basename(p)}#{i}", 'doc': doc}
                        out.write(json.dumps(rec, ensure_ascii=False) + '\n')
                        n += 1
                        widths[len(doc) - 1] += 1
        if n > 0:
            os.replace(tmp_path, out_path)          # 覆盖上一批（rename 原子替换）
        else:
            # 没有数据行：保留原有 JSONL（空表结构优先），临时文件改名留痕便于排查
            os.replace(tmp_path, out_path + '.empty')
        top = widths.most_common(1)[0] if widths else (0, 0)
        report.append((t, n, expect, top[0], f'列数分布 {dict(widths)}'))
    print(f"{'表':28s}{'行数':>8s}{'期望列':>7s}{'实际列':>7s}  判定")
    ok = 0
    for t, n, expect, got, extra in report:
        verdict = 'OK' if (expect == 0 or got == expect) else f'缺 {expect-got} 列'
        if verdict == 'OK':
            ok += 1
        print(f"{t:28s}{n:>8d}{expect:>7d}{got:>7d}  {verdict}   {extra[:60]}")
    print(f"\n合计 {len(report)} 表，列数一致 {ok} 张；输出目录 {OUT}")


if __name__ == '__main__':
    args = sys.argv[1:]
    if args in (['--all'], ['--all-empty']):
        cols = load_columns()
        tables = [t for t in cols if t != 'sysdiagrams']
        if args == ['--all-empty']:
            tables = [t for t in tables if len(files_for(t)) == 1]
        # 只有 --all 是全量重建（清目录）；--all-empty 只补空表结构，单表只覆盖自己
        main(tables, truncate_missing=(args == ['--all']))
    else:
        main(args)
