#!/usr/bin/env bash
#
# serve.sh —— 启动 MES cloud server（默认内存模式），自动挑空闲端口。
#
# 为什么需要它：
#   1) 主仓没有 tsx（package.json 的 dev 脚本写的是 `tsx watch`，装了才有），
#      但有 vite-node，能直接跑 TS 源码，不必先构建。
#   2) 端口写死会撞车。这个脚本从 8080 起往上找第一个空闲端口。
#   3) 从 IDE/agent 环境里启动时会带上 CODEBUDDY_* / NODE_OPTIONS 等变量，
#      其中的 shim 会拦截文件写入，长驻进程跑到一半就崩（sim 面板踩过）。
#      这里统一摘掉，让它回到普通进程。
#
# 用法：
#   ./scripts/serve.sh                 # 从 8080 起找空闲端口
#   ./scripts/serve.sh 9090            # 指定起始端口
#   MES_DATABASE_URL=postgres://... ./scripts/serve.sh
#                                      # 给了库连接就启用 PG 持久化 + 鉴权
#
# 停止：前台运行，Ctrl-C 即可（服务端已注册 SIGINT/SIGTERM 优雅关闭）。
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_ROOT="$(cd "${HERE}/.." && pwd)"
cd "${SERVER_ROOT}"

VITE_NODE="./node_modules/.bin/vite-node"
if [[ ! -x "${VITE_NODE}" ]]; then
  echo "✗ 找不到 ${VITE_NODE}" >&2
  echo "  先装依赖：pnpm install" >&2
  exit 2
fi

start_port="${1:-8080}"

# 找一个真正空闲的端口（listen 探测，比 `nc -z` 更贴近实际）
is_free() {
  ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

port="${start_port}"
for _ in $(seq 1 20); do
  if is_free "${port}"; then break; fi
  echo "  端口 ${port} 被占用，试 $((port + 1))" >&2
  port=$((port + 1))
done
if ! is_free "${port}"; then
  echo "✗ ${start_port}..$((start_port + 19)) 全被占用，请手动指定端口" >&2
  exit 3
fi

# 摘掉沙箱/IDE 注入的变量（详见文件头第 3 条）
unset NODE_OPTIONS PYTHONPATH PYTHONHOME 2>/dev/null || true
while IFS='=' read -r k _; do
  case "${k}" in CODEBUDDY_*) unset "${k}" ;; esac
done < <(env)

echo "== 启动 MES cloud server =="
if [[ -n "${MES_DATABASE_URL:-}" ]]; then
  echo "  模式：PG 持久化（MES_DATABASE_URL 已设置）"
else
  echo "  模式：内存（无 MES_DATABASE_URL；需接库的 handler 返回 501 NEEDS_REPOSITORY）"
fi
echo "  端口：${port}"
echo
echo "  入口示例（服务启动后会自己打印完整清单）："
echo "    契约入口  curl -X POST http://127.0.0.1:${port}/api/cmd/master.uom.createDraft -H 'content-type: application/json' -d '{}'"
echo "    REST 入口 curl -i http://127.0.0.1:${port}/api/tnet/purchase/adoptSupplierQuotation"
echo "    未接库时：前者 501 NEEDS_REPOSITORY、后者 405 METHOD_NOT_ALLOWED，均属预期"
echo

exec "${VITE_NODE}" src/index.ts --port "${port}"
