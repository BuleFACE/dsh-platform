# -*- coding: utf-8 -*-
"""
paramiko SSH 辅助模块（测试 VM 192.168.66.10, Debian13 x86_64, k3s）。
所有 Linux 命令均经此模块执行；sudo 走 `echo pp521 | sudo -S`。
仅本任务使用，随交付包保留以便复跑。
"""
import socket
import sys
import time
import traceback

import paramiko

HOST = "192.168.66.10"
PORT = 22
USER = "raticat"
PWD = "pp521"


def connect():
    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    cli.connect(HOST, port=PORT, username=USER, password=PWD, timeout=15,
                allow_agent=False, look_for_keys=False)
    return cli


def run(cli, cmd, timeout=120, sudo=False):
    """执行命令，返回 dict: command, exit_code, stdout, stderr, duration_s。"""
    if sudo:
        cmd = f"echo {PWD} | sudo -S bash -c {_shell_quote(cmd)}"
    t0 = time.time()
    stdin, stdout, stderr = cli.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", errors="replace")
    err = stderr.read().decode("utf-8", errors="replace")
    rc = stdout.channel.recv_exit_status()
    return {
        "command": cmd,
        "exit_code": rc,
        "stdout": out,
        "stderr": err,
        "duration_s": round(time.time() - t0, 2),
    }


def _shell_quote(s):
    return "'" + s.replace("'", "'\"'\"'") + "'"


def print_result(label, r, raw_file=None):
    lines = []
    lines.append(f"===== {label} | exit_code={r['exit_code']} | {r.get('duration_s', 0)}s =====")
    lines.append(f"$ {r['command']}")
    if r["stdout"]:
        lines.append("[stdout]")
        lines.append(r["stdout"].rstrip("\n"))
    if r["stderr"]:
        lines.append("[stderr]")
        lines.append(r["stderr"].rstrip("\n"))
    lines.append("")
    text = "\n".join(lines)
    print(text)
    if raw_file:
        with open(raw_file, "a", encoding="utf-8") as f:
            f.write(text + "\n")
    return text


if __name__ == "__main__":
    # CLI: python _ssh.py <command...>  （调试用）
    cli = connect()
    r = run(cli, " ".join(sys.argv[1:]), timeout=180)
    print_result("cli", r)
    cli.close()
    sys.exit(r["exit_code"])
