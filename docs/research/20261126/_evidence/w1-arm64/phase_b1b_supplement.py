# -*- coding: utf-8 -*-
"""Phase B1b — 补充 amd64 取证：真实 ELF 架构、os-release、passwd/group、s6 服务树、包装脚本。"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("B13_copy_etc_s6", "docker cp gitea-amd64-probe:/etc/os-release ~/gitea-arm64-probe/amd64/os-release 2>&1; echo rc1=$?; docker cp gitea-amd64-probe:/etc/passwd ~/gitea-arm64-probe/amd64/passwd 2>&1; echo rc2=$?; docker cp gitea-amd64-probe:/etc/group ~/gitea-arm64-probe/amd64/group 2>&1; echo rc3=$?; docker cp gitea-amd64-probe:/etc/s6 ~/gitea-arm64-probe/amd64/s6 2>&1; echo rc4=$?; find ~/gitea-arm64-probe/amd64/s6 -type f 2>&1"),
    ("B14_file_readelf_real_amd64", "file ~/gitea-arm64-probe/amd64/gitea-app 2>&1; echo '---'; readelf -h ~/gitea-arm64-probe/amd64/gitea-app 2>&1 | head -22; echo '---'; ldd ~/gitea-arm64-probe/amd64/gitea-app 2>&1; echo ldd_rc=$?"),
    ("B15_wrapper_script", "cat ~/gitea-arm64-probe/amd64/gitea 2>&1"),
    ("B16_os_release_passwd", "echo '== os-release =='; cat ~/gitea-arm64-probe/amd64/os-release 2>&1; echo '== passwd =='; cat ~/gitea-arm64-probe/amd64/passwd 2>&1; echo '== group =='; cat ~/gitea-arm64-probe/amd64/group 2>&1"),
    ("B17_s6_tree", "find ~/gitea-arm64-probe/amd64/s6 -type f -exec echo '=== {} ===' \\; -exec cat {} \\; 2>&1"),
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
        records.append({"phase": "B1b", "label": label, "command": cmd,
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
