#!/usr/bin/env bash
#
# serve-local.sh —— 本地一体化启动（云 + 端对本地即可用）
#
# 与 serve911.sh 的区别（为什么另起一个）：
#   ① 额外把 cloud/im/.env 里的 IM 凭据 export 进进程（index.ts 自己不读 .env），
#      否则 IM 会「加载了路由但没凭证」——日志显示已接、实际 /api/im/health 里 ok:false。
#   ② 固定 DEV_TENANT_ID=1111…（正式库数据所在租户）。不设就会用 2222…，
#      表现为「接口全 200、读 records_data 的页面全空」——比 500 难查十倍。
#   ③ 默认只绑 127.0.0.1（本地联调）。要局域网临时加 --host 0.0.0.0 参数。
#
# 用法：
#   ./scripts/serve-local.sh              # 8080，只绑本机
#   ./scripts/serve-local.sh 9090         # 指定端口
#   ./scripts/serve-local.sh 8080 0.0.0.0 # 端口 + 监听地址
#
# 停止：Ctrl-C（服务端已注册 SIGINT/SIGTERM 优雅关闭）

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_ROOT="$(cd "${HERE}/.." && pwd)"
CLOUD_ROOT="$(cd "${SERVER_ROOT}/.." && pwd)"
cd "${SERVER_ROOT}"

PORT="${1:-8080}"
HOST="${2:-127.0.0.1}"

# ── 库与租户（与 serve911.sh 同口径）──
export MES_DATABASE_URL="${MES_DATABASE_URL:-postgres://mrpmes@127.0.0.1:5432/mes_shard_01}"
export AUTH_MODE="${AUTH_MODE:-off}"
export DEV_TENANT_ID="${DEV_TENANT_ID:-11111111-1111-4111-8111-111111111111}"

# ── IM 凭据：从 cloud/im/.env 读，只 export，不回显 ──
IM_ENV="${CLOUD_ROOT}/im/.env"
if [ -f "${IM_ENV}" ]; then
  set -a
  # shellcheck disable=SC1090
  . "${IM_ENV}"
  set +a
  # 存档库租户跟随 MES 租户（index.ts 读 IM_TENANT_ID / MES_TENANT_ID）
  export IM_TENANT_ID="${IM_TENANT_ID:-${DEV_TENANT_ID}}"
  # 存档群列表：从 group-map.json 自动派生，不手工维护（漏配会让 archive/status 的 groups 为空）
  GROUP_MAP="${CLOUD_ROOT}/im/group/group-map.json"
  if [ -z "${IM_ARCHIVE_GROUPS:-}" ] && [ -f "${GROUP_MAP}" ]; then
    IM_ARCHIVE_GROUPS="$(env -u NODE_OPTIONS node -e '
      try { const g = require(process.argv[1]);
        process.stdout.write(Object.values(g.groups || {}).map(x => x.groupId).filter(Boolean).join(","));
      } catch { process.stdout.write(""); }' "${GROUP_MAP}" 2>/dev/null || true)"
    export IM_ARCHIVE_GROUPS
  fi
  IM_STATUS="已加载（SDKAppID ${IM_SDKAPPID:-?}，存档群 $(printf '%s' "${IM_ARCHIVE_GROUPS:-}" | tr ',' '\n' | grep -c . ) 个）"
else
  IM_STATUS="缺失（${IM_ENV} 不存在）—— /api/im/* 将无凭证"
fi

echo "== 本地启动 =="
echo "   DSN    : ${MES_DATABASE_URL}"
echo "   租户   : ${DEV_TENANT_ID}"
echo "   AUTH   : ${AUTH_MODE}"
echo "   IM     : ${IM_STATUS}"
echo "   监听   : ${HOST}:${PORT}"
echo ""

if lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "✗ 端口 ${PORT} 已被占用，先停旧实例" >&2
  lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >&2 | head -3
  exit 3
fi

# 摘掉 IDE/沙箱注入的变量（NODE_OPTIONS 的 shim 会把长驻进程弄崩）
unset NODE_OPTIONS PYTHONPATH PYTHONHOME 2>/dev/null || true
while IFS='=' read -r k _; do
  case "${k}" in CODEBUDDY_*) unset "${k}" ;; esac
done < <(env)

exec "${SERVER_ROOT}/node_modules/.bin/vite-node" src/index.ts --port "${PORT}" --host "${HOST}"
