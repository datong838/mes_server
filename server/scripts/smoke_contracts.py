#!/usr/bin/env python3
"""smoke_contracts.py —— 契约层冒烟：把 manifest 里的每条 apiId 都打一遍。

为什么需要（2026-11-30 实测）：
  单元测试是"直接 import handler 调函数"，看不到**装配层**的问题 ——
  registry 解析、路由匹配、契约分派、错误码 → HTTP 状态映射，任何一环错都会让
  某条契约在真实 HTTP 下崩成 500，而单测全绿。这个脚本专门打这一层。

判据（不是"必须是 200"）：
  空 body 打过去，**400 是正常的**（说明进了 handler、参数校验生效）；
  501 也正常（需库的 handler 在内存模式下显性失败）；
  404 只该出现在"有实现无 schema 的幽灵 handler"上；
  唯独 **500 和连接异常是不可接受的** —— 它意味着代码崩了或装配错了。

用法：
  python3 scripts/smoke_contracts.py                 # 自己起服务（端口 18099 起找空闲）
  python3 scripts/smoke_contracts.py --port 8080     # 指定端口（该端口需已有服务在跑）
  python3 scripts/smoke_contracts.py --base http://127.0.0.1:8080   # 直接用已有服务
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

SERVER_ROOT = Path(__file__).resolve().parent.parent
MANIFEST = SERVER_ROOT / "src" / "http" / "handler-manifest.json"

# 可以接受的状态码 → 含义（用于报告，不用于判定；判定只看 500/连接异常）
ACCEPTABLE = {
    400: "参数校验拦住（handler 链路通）",
    401: "需要租户上下文",
    404: "幽灵 handler（有实现无 schema）或路由未注册",
    405: "方法不符（如 query 用了 POST）",
    422: "契约版本/字段校验",
    200: "空 body 也成功（少见）",
    201: "已创建",
    409: "冲突/幂等",
    501: "NEEDS_REPOSITORY（内存模式显性失败）",
}


def load_apiids() -> list[str]:
    data = json.loads(MANIFEST.read_text(encoding="utf-8"))
    return [e["apiId"] for e in data.get("entries") or [] if e.get("entry")]


def post(base: str, api_id: str, timeout: float = 8.0) -> tuple[int | str, str]:
    req = urllib.request.Request(
        f"{base}/api/cmd/{api_id}", data=b"{}", method="POST",
        headers={"content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(300).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read(300).decode("utf-8", "replace")
    except Exception as e:                                   # noqa: BLE001
        return "CONN_ERR", str(e)[:200]


def port_free(port: int) -> bool:
    out = subprocess.run(["/usr/sbin/lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"],
                         capture_output=True, text=True)
    return not out.stdout.strip()


def start_server(start_port: int) -> tuple[subprocess.Popen, int]:
    """用 serve.sh 起服务，返回 (进程, 实际端口)。"""
    port = start_port
    for _ in range(20):
        if port_free(port):
            break
        port += 1
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("CODEBUDDY_") and k not in ("PYTHONPATH", "NODE_OPTIONS")}
    log = open("/tmp/smoke_contracts.log", "wb")
    p = subprocess.Popen(["bash", str(SERVER_ROOT / "scripts" / "serve.sh"), str(port)],
                         cwd=str(SERVER_ROOT), env=env, stdout=log, stderr=subprocess.STDOUT,
                         start_new_session=True)
    deadline = time.time() + 60
    while time.time() < deadline:
        if not port_free(port):
            return p, port
        time.sleep(0.5)
    raise RuntimeError(f"60s 内没等到端口 {port} 监听（日志 /tmp/smoke_contracts.log）")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0, help="已有服务的端口")
    ap.add_argument("--base", default="", help="已有服务的基址，如 http://127.0.0.1:8080")
    ap.add_argument("--stop-on-500", action="store_true", help="遇到第一条 500 就停")
    a = ap.parse_args()

    ids = load_apiids()
    if not ids:
        print(f"✗ {MANIFEST} 里没有 apiId")
        return 2

    proc = None
    if a.base:
        base = a.base.rstrip("/")
    elif a.port:
        base = f"http://127.0.0.1:{a.port}"
    else:
        proc, port = start_server(18099)
        base = f"http://127.0.0.1:{port}"
        print(f"已起服务：{base}（pid={proc.pid}）")

    stat: collections.Counter = collections.Counter()
    bad: list[tuple[str, int | str, str]] = []
    t0 = time.time()
    try:
        for aid in ids:
            code, body = post(base, aid)
            stat[code] += 1
            if code == 500 or code == "CONN_ERR":
                bad.append((aid, code, body[:160]))
                if a.stop_on_500:
                    break
    finally:
        if proc is not None:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except OSError:
                pass
            time.sleep(1)

    total = sum(stat.values())
    print(f"\n== 契约冒烟：{total} 条 · 耗时 {time.time() - t0:.1f}s ==")
    for code, n in sorted(stat.items(), key=lambda x: str(x[0])):
        note = ACCEPTABLE.get(code if isinstance(code, int) else -1, "")
        print(f"  {str(code):<8} {n:>4}  {note}")

    # 配平检查：各档之和必须等于 manifest 条数（防止静默漏打）
    if total != len(ids):
        print(f"\n⚠ 只打到 {total}/{len(ids)} 条，有漏打")

    if bad:
        print(f"\n✗ 不可接受项 {len(bad)} 条（500 / 连接异常）：")
        for aid, code, body in bad:
            print(f"  {code}  {aid}\n      {body}")
        return 1

    print("\n✓ 0 条 500 / 连接异常")
    return 0


if __name__ == "__main__":
    sys.exit(main())
