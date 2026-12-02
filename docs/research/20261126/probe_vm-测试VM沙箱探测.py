# -*- coding: utf-8 -*-
"""
只读探测脚本：连接 192.168.66.10 (x86 Debian13 测试 VM)，采集 DSH sandbox-local
相关内核与工具能力。仅执行 cat/sysctl/uname/which/--version 及一次与源码一致的
bwrap `true` 功能性探针；不安装软件、不改系统配置。
"""
import json
import os
import socket
import sys
import traceback
import paramiko

OUT_JSON = os.path.join(os.path.dirname(os.path.abspath(__file__)), "probe_results.json")

HOST = "192.168.66.10"
PORT = 22
USER = "raticat"
PWD = "pp521"

# (标签, 命令)  全部为只读/非变更操作
COMMANDS = [
    ("identity", "id; echo '---'; uname -a; echo '---'; uname -r; echo '---'; cat /etc/os-release"),
    ("bwrap_path", "command -v bwrap; echo rc=$?; which bwrap 2>&1; echo rc=$?"),
    ("bwrap_version", "bwrap --version 2>&1; echo rc=$?"),
    ("lsm_list", "cat /sys/kernel/security/lsm 2>&1; echo rc=$?"),
    ("kernel_config_landlock", "ls /boot/config-* 2>&1; echo '---'; grep -i landlock /boot/config-$(uname -r) 2>&1; echo rc=$?"),
    ("kernel_config_misc", "grep -E 'CONFIG_USER_NS|CONFIG_SECCOMP|CONFIG_SECCOMP_FILTER|CONFIG_LANDLOCK|CONFIG_CHECKPOINT_RESTORE' /boot/config-$(uname -r) 2>&1; echo rc=$?"),
    ("userns_sysctl", "sysctl kernel.unprivileged_userns_clone 2>&1; echo rc=$?; echo '---'; cat /proc/sys/kernel/unprivileged_userns_clone 2>&1; echo rc=$?; echo '---'; cat /proc/sys/user/max_user_namespaces 2>&1; echo rc=$?"),
    ("seccomp_status", "grep -E 'Seccomp|CapEff|NoNewPrivs' /proc/self/status 2>&1; echo rc=$?"),
    ("cgroup_v2", "stat -fc %T /sys/fs/cgroup 2>&1; echo rc=$?; echo '---'; mount | grep cgroup 2>&1; echo rc=$?"),
    ("landlock_sysfs", "ls -l /sys/kernel/security/ 2>&1 | grep -i landlock; echo rc=$?; ls -ld /sys/kernel/security/landlock 2>&1; echo rc=$?"),
    ("node_dsh_presence", "command -v node 2>&1; node --version 2>&1; echo '---'; command -v npm 2>&1; echo '---'; ls -la ~ 2>&1; echo '---'; find / -maxdepth 5 -name 'landlock-run*' 2>/dev/null | head -n 20"),
    # 与源码 defaultProbeBwrap 一致的功能性探针：read-only 配置 + true，不写盘
    ("bwrap_functional_probe", "bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true 2>&1; echo rc=$?"),
]


def main():
    results = []
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(HOST, port=PORT, username=USER, password=PWD, timeout=15,
                       allow_agent=False, look_for_keys=False)
    except (paramiko.AuthenticationException, paramiko.SSHException, socket.timeout,
            socket.gaierror, OSError) as e:
        # 连接失败：如实记录原始异常，不编造输出
        detail = {
            "exc_type": type(e).__name__,
            "message": str(e),
            "errno": getattr(e, "errno", None),
            "repr": repr(e),
            "traceback": traceback.format_exc(),
        }
        print("CONNECT_ERROR:", detail["exc_type"], detail["message"])
        results.append({"connect_error": detail})
        with open(OUT_JSON, "w", encoding="utf-8") as f:
            json.dump(results, f, ensure_ascii=False, indent=2)
        sys.exit(2)

    for label, cmd in COMMANDS:
        stdin, stdout, stderr = client.exec_command(cmd, timeout=30)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        rc = stdout.channel.recv_exit_status()
        results.append({"label": label, "command": cmd, "exit_code": rc,
                        "stdout": out, "stderr": err})
        print(f"===== {label} (rc={rc}) =====")
        print(f"$ {cmd}")
        if out:
            print(out, end="")
        if err:
            print("[stderr]", err, end="")
        print()

    client.close()
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print("DONE")


if __name__ == "__main__":
    main()
