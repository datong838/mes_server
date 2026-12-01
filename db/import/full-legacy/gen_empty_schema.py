#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""空表结构记录生成器

72 张 0 行老表没有数据行可导，但**结构必须留住**（用户要求"空表也要有维度空间"）。
为每张空表产 1 条结构记录：
  kind = legacy.schema.<表>
  key  = <表>
  doc  = { table, columns:[{name,type,max_length,nullable}], row_count:0, empty:true }
这样"空表在建"，且列定义可被后续接口/校验直接读取，不依赖 911 建表。
"""
import csv, json, os, collections

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../..'))
META = os.path.join(ROOT, 'docs/dbmodule/旭德MES解析/MES数据库解析/数据导出')
OUT = os.path.join(os.path.dirname(__file__), '_jsonl')
LEDGER = os.path.join(ROOT, 'tasknet/收尾探查-承接台账.csv')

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
