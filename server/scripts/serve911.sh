#!/usr/bin/env bash
#
# serve911.sh —— 一条命令起「页面能真出数」的后端（2026-12-04 事故整改产物）
#
# 背景（别再踩）：
#   本仓库没有 .env，后端连哪个库只由 MES_DATABASE_URL 决定。
#   起错库时端口照样通、/api 也照样有响应，只是业务接口全 500
#   （42P01 relation "sales_order" does not exist）——看起来像"服务好了"，实际全废。
#
# 这个脚本把三件事绑成一步，任何一步不过就直接退出：
#   ① 定库：默认 mes_shard_01（**2026-12-06 起正式库**：911 全量导入完成、
#      双验收全绿、两库 15/15 关键表行数一致；见 tasknet 清单六十四/六十五节）
#   ② 验库：先跑 preflight-db.mjs（缺表 = exit 2，不给"起了但废着"的机会）
#   ③ 探活：起来后真打一次 /api/tnet/page/systemOverview，要求返回 cards
#
# 演练库 mes_911_ddl_probe 保留（验收基准 + 回滚参照），显式指定即可起：
#   MES_DATABASE_URL=postgres://mrpmes@127.0.0.1:5432/mes_911_ddl_probe ./scripts/serve911.sh
#
# 用法：
#   ./scripts/serve911.sh                # 默认 8080
#   ./scripts/serve911.sh 9090           # 指定端口
#   MES_DATABASE_URL=postgres://... ./scripts/serve911.sh   # 显式换库（会先验表）
#
# 停止：Ctrl-C（服务端已注册 SIGINT/SIGTERM 优雅关闭）
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_ROOT="$(cd "${HERE}/.." && pwd)"
cd "${SERVER_ROOT}"

DEFAULT_DSN="postgres://mrpmes@127.0.0.1:5432/mes_shard_01"
export MES_DATABASE_URL="${MES_DATABASE_URL:-${DEFAULT_DSN}}"
export AUTH_MODE="${AUTH_MODE:-off}"

# 2026-12-04 第二个坑：AUTH_MODE=off 时后端会注入「开发租户」principal，
# 默认值是 22222222-...（测试租户），而演练库数据全在 11111111-... 下
# （实测 records_data：1111=1,391,125 行 / 2222=2 行；sales_order：1111=31,734 / 2222=0）。
# 不覆盖就会「接口通、按租户过滤的页面全空」——比 500 更难发现。
export DEV_TENANT_ID="${DEV_TENANT_ID:-11111111-1111-4111-8111-111111111111}"

PORT="${1:-8080}"

echo "== ① 定库 =="
echo "   DSN : ${MES_DATABASE_URL}"
echo "   AUTH: ${AUTH_MODE}"
echo "   租户: ${DEV_TENANT_ID}（DEV_TENANT_ID）"

echo "== ② 验库（缺表就停，不再起个"能连不能用"的服务） =="
if ! env -u NODE_OPTIONS node "${HERE}/preflight-db.mjs"; then
  echo "" >&2
  echo "✗ 库不合格，已中止。可选：" >&2
  echo "   node scripts/preflight-db.mjs --scan     # 看哪个库合格" >&2
  echo "   MES_DATABASE_URL=postgres://... ./scripts/serve911.sh   # 显式指定" >&2
  exit 2
fi

# 摘掉 IDE/沙箱注入的变量（NODE_OPTIONS 的 shim 会把长驻进程弄崩）
unset NODE_OPTIONS PYTHONPATH PYTHONHOME 2>/dev/null || true
while IFS='=' read -r k _; do
  case "${k}" in CODEBUDDY_*) unset "${k}" ;; esac
done < <(env)

if lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "✗ 端口 ${PORT} 已被占用（可能是上一个实例），先停掉再起" >&2
  exit 3
fi

echo "== ②.5 工时统计自愈（launchd 兜底：幂等补跑昨日+当月，<2s） =="
# 背景：mes-stat 的 launchd 定时在部分会话环境装不上（bootstrap IO error）。
# 起服前补跑一次——daily/monthly 幂等，跑过即 no-op；失败不阻塞起服（统计是增强不是硬前置）。
if [ -f "${HERE}/stat_worker_hours.mjs" ]; then
  (env -u NODE_OPTIONS node "${HERE}/stat_worker_hours.mjs" daily \
    && env -u NODE_OPTIONS node "${HERE}/stat_worker_hours.mjs" monthly "$(date +%Y-%m)") >/dev/null 2>&1 \
    && echo "   ✓ 统计已刷新（daily + monthly）" \
    || echo "   ⚠ 统计自愈跳过（非阻塞）"
fi

echo "== ③ 起服并探活 =="
"${SERVER_ROOT}/node_modules/.bin/vite-node" src/index.ts --port "${PORT}" &
SERVER_PID=$!
trap 'kill "${SERVER_PID}" 2>/dev/null || true' INT TERM EXIT

# 等端口
for _ in $(seq 1 40); do
  if lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then break; fi
  sleep 0.5
done
if ! lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "✗ 服务 20s 内没起来，看上面的启动日志" >&2
  exit 4
fi

PROBE="$(curl -s -m 10 "http://127.0.0.1:${PORT}/api/tnet/page/systemOverview" || true)"
if printf '%s' "${PROBE}" | grep -q '"cards"'; then
  echo "✅ 探活通过：systemOverview 返回 cards（页面能真出数）"
elif printf '%s' "${PROBE}" | grep -q '42P01'; then
  echo "✗ 探活失败：库缺表（42P01）—— 换库，别用这个" >&2
  printf '%s\n' "${PROBE}" | head -c 200 >&2
  exit 5
else
  echo "⚠ 探活结果异常，请人工看一眼：" >&2
  printf '%s\n' "${PROBE}" | head -c 200 >&2
fi

echo "   监听 http://127.0.0.1:${PORT}  （Ctrl-C 停止）"
wait "${SERVER_PID}"
