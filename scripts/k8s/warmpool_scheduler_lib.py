#!/usr/bin/env python3
"""
暖池调度器 Phase 1 部署/取证公共库（VM SSH + k3s 包装）。

环境变量覆盖（不写死地址/凭据）：
    VM_HOST  默认 192.168.66.10
    VM_USER  默认 raticat
    VM_PWD   必填，无默认值（缺失时脚本报错退出，避免口令随仓库分发）
    K3S_BIN  默认 "k3s kubectl"（sudo -A 包装）

说明：
    - sudo 需密码；统一用 SUDO_ASKPASS + sudo -A（Phase0 已验证 `exec echo pw | sudo -S` 写法失效）。
    - 本库只连测试 VM（192.168.66.10），不接触生产网 192.168.11.x。
"""
from __future__ import annotations

import os
import sys
import time
from typing import Callable, Optional

import paramiko

HOST = os.environ.get("VM_HOST", "192.168.66.10")
USER = os.environ.get("VM_USER", "raticat")
PWD = os.environ.get("VM_PWD")
if not PWD:
    sys.exit("缺少 VM_PWD：请通过环境变量提供测试 VM 口令（仓库内不保存凭据）")
K3S_BIN = os.environ.get("K3S_BIN", "k3s kubectl")

ASKPASS_SETUP = (
    "printf '#!/bin/sh\\necho %s\\n' > $HOME/askpass.sh && chmod +x $HOME/askpass.sh" % PWD
)


def connect() -> paramiko.SSHClient:
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=22, username=USER, password=PWD, timeout=15)
    # 确保 askpass 助手存在（幂等）
    stdin, stdout, _ = c.exec_command(ASKPASS_SETUP, timeout=15)
    stdout.channel.recv_exit_status()
    return c


def run(c: paramiko.SSHClient, cmd: str, timeout: int = 180) -> tuple[int, str, str]:
    """在 VM 上执行命令；sudo 走 SUDO_ASKPASS。返回 (rc, stdout, stderr)。"""
    full = f"export SUDO_ASKPASS=$HOME/askpass.sh; {cmd}"
    stdin, stdout, stderr = c.exec_command(full, timeout=timeout)
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    rc = stdout.channel.recv_exit_status()
    return rc, out, err


def k3s(c: paramiko.SSHClient, *args: str, timeout: int = 180) -> tuple[int, str, str]:
    """执行 k3s kubectl 子命令。"""
    return run(c, f"sudo -A {K3S_BIN} {' '.join(args)}", timeout=timeout)


def upload(c: paramiko.SSHClient, local: str, remote: str) -> None:
    sftp = c.open_sftp()
    sftp.put(local, remote)
    sftp.close()


def upload_text(c: paramiko.SSHClient, text: str, remote: str) -> None:
    sftp = c.open_sftp()
    with sftp.file(remote, "w") as f:
        f.write(text)
    sftp.close()


def wait_for(
    c: paramiko.SSHClient,
    check: Callable[[], tuple[bool, str]],
    timeout: int = 120,
    interval: int = 3,
    on_tick: Optional[Callable[[str], None]] = None,
) -> bool:
    """轮询直到 check() 返回 True 或超时。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        ok, msg = check()
        if on_tick:
            on_tick(msg)
        if ok:
            return True
        time.sleep(interval)
    return False


def save_evidence(path: str, title: str, lines: list[str]) -> None:
    """把一段取证输出落盘到证据目录。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"# {title}\n# captured: {time.strftime('%Y-%m-%d %H:%M:%S')}\n\n")
        f.write("\n".join(lines))
        if not lines[-1].endswith("\n"):
            f.write("\n")


if __name__ == "__main__":
    # 自检：连接并打印节点信息
    cli = connect()
    rc, out, err = k3s(cli, "get", "nodes", "-o", "wide")
    print(out)
    if err.strip():
        print("[stderr]", err.strip())
    cli.close()
    sys.exit(0 if rc == 0 else 1)
