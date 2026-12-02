# -*- coding: utf-8 -*-
"""Phase B1c — Alpine 版本、已装包（musl/openssh/s6 等）、脚本内内核/模块引用排查。"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("B18_copy_apk", "docker cp gitea-amd64-probe:/usr/lib/os-release ~/gitea-arm64-probe/amd64/os-release 2>&1; echo rc1=$?; docker cp gitea-amd64-probe:/lib/apk/db/installed ~/gitea-arm64-probe/amd64/apk-installed 2>&1; echo rc2=$?; ls -l ~/gitea-arm64-probe/amd64/os-release ~/gitea-arm64-probe/amd64/apk-installed"),
    ("B19_os_release", "cat ~/gitea-arm64-probe/amd64/os-release 2>&1"),
    ("B20_apk_key_pkgs", "grep -E '^P:(musl|busybox|alpine-base|bash|ca-certificates|curl|gettext|git|linux-pam|openssh|s6|sqlite|su-exec|gnupg|sqlite-libs|apk-tools)' ~/gitea-arm64-probe/amd64/apk-installed 2>&1; echo '---versions---'; for p in musl busybox openssh s6 su-exec git sqlite-libs; do awk -v p=\"$p\" '/^P:/{pkg=substr($0,3)} /^V:/{if(pkg==p) print pkg\" \"substr($0,3)}' ~/gitea-arm64-probe/amd64/apk-installed; done"),
    ("B21_kernel_refs_in_scripts", "grep -inE 'modprobe|insmod|sysctl|mount |/proc|/sys|namespace|landlock|seccomp|cgroup|device|/dev/' ~/gitea-arm64-probe/amd64/entrypoint -R ~/gitea-arm64-probe/amd64/s6 2>&1; echo grep_rc=$?"),
    ("B22_data_tree_in_image", "docker export gitea-amd64-probe | tar -tf - 2>/dev/null | grep -E '^\\./data' | head -20; echo list_rc=$?"),
]


def load_raw():
    if os.path.exists(RAW):
        with open(RAW, "r", encoding="utf-8") as f:
            return json.load(f)
    return []


def main():
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(HOST, port=PORT, username=USER, password=PWD, timeout=15,
                   allow_agent=False, look_for_keys=False)
    records = load_raw()
    for label, cmd in COMMANDS:
        stdin, stdout, stderr = client.exec_command(cmd, timeout=90)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        rc = stdout.channel.recv_exit_status()
        records.append({"phase": "B1c", "label": label, "command": cmd,
                        "exit_code": rc, "stdout": out, "stderr": err})
        print(f"===== {label} (rc={rc}) =====")
        print(f"$ {cmd}")
        if out:
            print(out, end="")
        if err:
            print("[stderr]", err, end="")
        print()
    client.close()
    with open(RAW, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)
    print("DONE, records:", len(records))


if __name__ == "__main__":
    main()
