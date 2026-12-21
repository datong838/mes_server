#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""空表结构记录生成器

72 张 0 行老表没有数据行可导，但**结构必须留住**（用户要求"空表也要有维度空间"）。
为每张空表产 1 条结构记录：
  kind = legacy.schema.<表>
  key  = <表>
  doc  = { table, columns:[{name,type,max_length,nullable}], row_count:0, empty:true }
这样"空表在建"，且列定义可被后续接口/校验直接读取，不依赖 911 建表。

⚠️ 执行顺序（写在最前面，因为搞错会静默清零结构记录）
  源头 CSV 更新后，三条命令的顺序**不能变**：
    1) python3 load_full.py --all            # 有数据的表 → legacy.full.<表>
    2) python3 gen_empty_schema.py           # 空表 → legacy.schema.<表>  ← 本脚本，必须夹在中间
    3) node    load_full.mjs --all           # 两者一起导进 records_data
  本脚本和第 1 步写的是**同一批文件** `_jsonl/<表>.jsonl`，谁后跑谁赢。

🐞 踩过的坑（2026-12-01，真丢过数据）
  现象：先跑 load_full.py --all，再跑 load_full.mjs --all，`legacy.schema.*` 从 72 张变 0 张，
        库总行数 1,391,100 → 1,391,028，少了整整 72 条结构记录，且**没有任何报错**。
  原因：load_full.py 对空表（CSV 只有表头）也 `open(...,'w')`，写出 0 字节文件，
        把本脚本刚生成的结构记录覆盖掉了。
  修法：load_full.py 已改成"先写 .tmp，只有数据行 > 0 才 rename 替换"，
        没数据行时保留原文件（并留 `<表>.jsonl.empty` 作痕迹）。
        所以现在顺序跑错也**不会**再清零——但正确顺序仍然是上面这个，别依赖兜底。
"""

import csv, json, os, collections

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../..'))
META = os.path.join(ROOT, 'docs/dbmodule/旭德MES解析/MES数据库解析/数据导出')
OUT = os.path.join(os.path.dirname(__file__), '_jsonl')
LEDGER = os.path.join(ROOT, 'tasknet/散文件归档-20261221/收尾探查族/收尾探查-承接台账.csv')

cols = collections.defaultdict(list)
with open(os.path.join(META, 'columns.csv'), encoding='utf-8-sig') as f:
    for r in csv.DictReader(f):
        if r['table_name'] == 'sysdiagrams':
            continue
        cols[r['table_name']].append({
            'name': r['column_name'], 'type': r['data_type'].lower(),
            'max_length': int(r['max_length']) if r['max_length'].isdigit() else None,
            'nullable': r['is_nullable'].strip().lower() in ('true', '1', 'yes'),
        })

empty = []
with open(LEDGER, encoding='utf-8-sig') as f:
    for r in csv.DictReader(f):
        if r['空表'] == '是':
            empty.append(r['老表'])

n = 0
for t in empty:
    path = os.path.join(OUT, f'{t}.jsonl')
    rec = {'kind': f'legacy.schema.{t}', 'key': t,
           'doc': {'table': t, 'row_count': 0, 'empty': True, 'columns': cols[t],
                   '_source': f'{t}#structure'}}
    # 空表 JSONL 里只有这一条结构记录（不是 0 行）
    with open(path, 'w', encoding='utf-8') as f:
        f.write(json.dumps(rec, ensure_ascii=False) + '\n')
    n += 1

print(f"空表结构记录 {n} 张，列定义合计 {sum(len(cols[t]) for t in empty)} 列")
for t in empty[:5]:
    print(f"  {t}: {len(cols[t])} 列")
