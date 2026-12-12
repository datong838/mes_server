#!/usr/bin/env bash
# start-debug-chrome.sh —— 隔离的 MES 调试 Chrome 启动器（2026-12-09 18:00）
#
# 用户要求：「不管有头还是无头，不要影响别人使用，要隔离好。」
#
# 隔离四原则：
#   1. 独立 user-data-dir（每次全新临时目录，绝不碰 ~/Library/.../Google/Chrome）
#   2. 禁扩展 / 禁同步 / 禁插件 / 禁默认浏览器检查（不读取、不改写用户任何状态）
#   3. 只监听 127.0.0.1（remote-debugging-address 显式绑定回环）
#   4. 用完 stop 即删临时 profile（本脚本 --stop 子命令）
#
# 用法：
#   bash start-debug-chrome.sh            # 启动（无头，默认）
#   bash start-debug-chrome.sh --headed   # 启动（有头，仅供肉眼验收）
#   bash start-debug-chrome.sh --stop     # 停止 + 删除临时 profile
#   bash start-debug-chrome.sh --status   # 查看状态

set -u

PORT="${DEBUG_CHROME_PORT:-9223}"
PROFILE_ROOT="/tmp/mes-debug-chrome"
PROFILE_DIR="$PROFILE_ROOT/profile-$PORT"
URL="${DEBUG_CHROME_URL:-http://localhost:5173/}"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PIDFILE="$PROFILE_ROOT/chrome-$PORT.pid"

status() {
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:$PORT/json/version" 2>/dev/null || echo 000)
  echo "端口 $PORT: $code"
  if [ -f "$PIDFILE" ]; then echo "pidfile: $(cat "$PIDFILE")"; fi
  echo "profile: $PROFILE_DIR $([ -d "$PROFILE_DIR" ] && echo '(存在)' || echo '(不存在)')"
}

stop_all() {
  local pids
  pids=$(pgrep -f "remote-debugging-port=$PORT" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "停止调试实例: $pids"
    kill -TERM $pids 2>/dev/null || true
    sleep 2
    pids=$(pgrep -f "remote-debugging-port=$PORT" 2>/dev/null || true)
    [ -n "$pids" ] && kill -KILL $pids 2>/dev/null || true
  else
    echo "无运行中的调试实例"
  fi
  rm -rf "$PROFILE_DIR" "$PIDFILE" 2>/dev/null || true
  echo "临时 profile 已删除"
  status
}

start() {
  local headed="${1:-no}"
  if curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/json/version" 2>/dev/null; then
    echo "端口 $PORT 已有实例在跑，先 --stop"; exit 1
  fi
  mkdir -p "$PROFILE_ROOT"
  rm -rf "$PROFILE_DIR"

  local args=(
    --remote-debugging-port="$PORT"
    --remote-debugging-address=127.0.0.1
    --user-data-dir="$PROFILE_DIR"
    --no-first-run
    --no-default-browser-check
    --disable-extensions
    --disable-component-extensions-with-background-pages
    --disable-sync
    --disable-plugins
    --window-size=1440,900
  )
  if [ "$headed" != "headed" ]; then
    args+=(--headless=new --no-sandbox --disable-gpu --disable-software-rasterizer --disable-dev-shm-usage)
  fi

  "$CHROME" "${args[@]}" "$URL" >"$PROFILE_ROOT/chrome-$PORT.log" 2>&1 &
  echo $! > "$PIDFILE"

  for i in $(seq 1 20); do
    if curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/json/version" 2>/dev/null; then
      echo "就绪（${i}s）→ http://127.0.0.1:$PORT"
      echo "隔离确认: profile=$PROFILE_DIR / 扩展=禁用 / 仅回环监听"
      return 0
    fi
    sleep 1
  done
  echo "启动超时，日志尾部："; tail -12 "$PROFILE_ROOT/chrome-$PORT.log" 2>/dev/null
  exit 1
}

case "${1:-}" in
  --stop)   stop_all ;;
  --status) status ;;
  --headed) start headed ;;
  "")       start ;;
  *) echo "未知参数：$1"; exit 2 ;;
esac
