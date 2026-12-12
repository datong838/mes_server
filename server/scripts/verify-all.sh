#!/usr/bin/env bash
# verify-all.sh —— 全站验收一条命令（2026-12-09）
#
# 背景：路由全集 549 条，而 verify-pages.cjs 只测映射表里的 419 条（D-85），
#       剩下 130 条旧业务页必须用 verify-extra-routes.cjs 补测，否则最该测的页恰好没测。
# 另一个坑：verify-pages.cjs 每次运行都会覆盖当天的 CSV，跑完再单页抽验会把全量结果冲掉。
#       所以本脚本跑完立刻另存一份 .full.csv。
#
# 用法：bash cloud/server/scripts/verify-all.sh [--skip-provenance]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT"
DAY="$(date +%Y%m%d)"
# 时区坑（2026-12-10 修）：子脚本原来用 toISOString()（UTC 日期）命名台账，
# 北京 00:00–08:00 会写成前一天，bash 这边按本机日期找 → 汇总静默报 0 页 0 请求。
# 现在由本脚本统一下发 LEDGER_DAY，所有子脚本共用同一个日期。
export LEDGER_DAY="$DAY"
LEDGER="tasknet/数据契约卡"

echo "=== 1/3 映射集（419 条）==="
node cloud/server/scripts/verify-pages.cjs --all --base=http://localhost:5173 | tail -3
if cp "${LEDGER}/验收-有请求页-${DAY}.csv" "${LEDGER}/验收-有请求页-${DAY}.full.csv"; then
  echo "已另存：验收-有请求页-${DAY}.full.csv"
else
  echo "!! 另存失败：${LEDGER}/验收-有请求页-${DAY}.csv 不存在（验收没写出结果，绝不能当绿）"; exit 1
fi

echo "=== 2/3 补测（映射表外的旧业务页）==="
node cloud/server/scripts/verify-extra-routes.cjs --all | tail -3

if [ "${1:-}" != "--skip-provenance" ]; then
  echo "=== 3/3 数字溯源 ==="
  node cloud/server/scripts/check-number-provenance.cjs --all | tail -2
fi

echo "=== 汇总 ==="
python3 - <<'PY'
import csv,os
d='tasknet/数据契约卡'; day=__import__('datetime').date.today().strftime('%Y%m%d')
def load(p):
    if not os.path.exists(p): return []
    return list(csv.DictReader(open(p,encoding='utf-8-sig')))
a=load(f'{d}/验收-有请求页-{day}.full.csv') or load(f'{d}/验收-有请求页-{day}.csv')
b=load(f'{d}/补测-额外路由-{day}.csv')
if not a or not b:
    raise SystemExit(f'!! 汇总失败：台账为空（映射集 {len(a)} 行 / 补测 {len(b)} 行，日期 {day}）—— 不许当绿')
def i(x,k):
    try: return int(float(x.get(k) or 0))
    except: return 0
ar=len({r['页面'] for r in a}); br=len({r['页面'] for r in b})
aw=len({r['页面'] for r in a if i(r,'业务请求数')>0}); bw=len({r['页面'] for r in b if i(r,'业务请求数')>0})
ae=len({r['页面'] for r in a if i(r,'异常')>0 or i(r,'失败请求')>0})
be=len({r['页面'] for r in b if i(r,'异常')>0 or i(r,'失败请求')>0})
print(f'映射集 {ar} 页 / 有请求 {aw} / 异常页 {ae}')
print(f'补测   {br} 页 / 有请求 {bw} / 异常页 {be}')
print(f'合计   {ar+br} 页 / 有请求 {aw+bw} / 异常页 {ae+be}')
PY

echo "完成。CSV 在 ${LEDGER}/ 下（*.full.csv 为映射集全量留档）"
