#!/usr/bin/env bash
# 本机 PG18（conda-forge 预编译，端口 5433）——开发用
# 云端部署仍用 docker-compose.yml（Linux 容器），两者互不干扰
set -uo pipefail
PGBIN="${PGBIN:-$HOME/pgenv18/bin}"
PGDATA="${PGDATA:-$HOME/pgdata18}"
PORT="${PGPORT:-5433}"

case "${1:-status}" in
  start)
    "$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PORT -k /tmp -c listen_addresses=127.0.0.1" \
      -l "$PGDATA/server.log" start ;;
  stop)   "$PGBIN/pg_ctl" -D "$PGDATA" stop -m fast ;;
  status) "$PGBIN/pg_ctl" -D "$PGDATA" status ;;
  psql)   shift; "$PGBIN/psql" -h 127.0.0.1 -p "$PORT" -U mrpmes -d mrpmes "$@" ;;
  *) echo "用法: $0 {start|stop|status|psql [选项]}"; exit 1 ;;
esac
