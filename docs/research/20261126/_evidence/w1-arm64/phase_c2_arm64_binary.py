# -*- coding: utf-8 -*-
"""
Phase C2 — arm64 容器 create（不启动），解出真实 gitea 二进制 / entrypoint / os-release /
apk 库 / s6 树；file/readelf 证明 aarch64，并与 amd64 留存件做 sha256、大小、架构对比。
"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("D01_create_arm64", "docker create --name gitea-arm64-probe gitea/gitea:28.4.0 2>&1; echo rc=$?"),
    ("D02_copy_arm64", "docker cp gitea-arm64-probe:/app/gitea/gitea ~/gitea-arm64-probe/arm64/gitea-app 2>&1; echo rc1=$?; docker cp gitea-arm64-probe:/usr/local/bin/gitea ~/gitea-arm64-probe/arm64/gitea 2>&1; echo rc2=$?; docker cp gitea-arm64-probe:/usr/bin/entrypoint ~/gitea-arm64-probe/arm64/entrypoint 2>&1; echo rc3=$?; docker cp gitea-arm64-probe:/usr/lib/os-release ~/gitea-arm64-probe/arm64/os-release 2>&1; echo rc4=$?; docker cp gitea-arm64-probe:/etc/passwd ~/gitea-arm64-probe/arm64/passwd 2>&1; echo rc5=$?; docker cp gitea-arm64-probe:/etc/group ~/gitea-arm64-probe/arm64/group 2>&1; echo rc6=$?; docker cp gitea-arm64-probe:/lib/apk/db/installed ~/gitea-arm64-probe/arm64/apk-installed 2>&1; echo rc7=$?; docker cp gitea-arm64-probe:/etc/s6 ~/gitea-arm64-probe/arm64/s6 2>&1; echo rc8=$?; ls -l ~/gitea-arm64-probe/arm64/"),
    ("D03_file_readelf_arm64", "file ~/gitea-arm64-probe/arm64/gitea-app 2>&1; echo '---'; readelf -h ~/gitea-arm64-probe/arm64/gitea-app 2>&1 | head -22"),
    ("D04_compare_binaries", "ls -l ~/gitea-arm64-probe/amd64/gitea-app ~/gitea-arm64-probe/arm64/gitea-app 2>&1; echo '---'; sha256sum ~/gitea-arm64-probe/amd64/gitea-app ~/gitea-arm64-probe/arm64/gitea-app 2>&1"),
    ("D05_arm64_os_apk", "cat ~/gitea-arm64-probe/arm64/os-release 2>&1; echo '---apk versions---'; for p in musl busybox openssh s6 su-exec git sqlite-libs; do awk -v p=\"$p\" '/^P:/{pkg=substr($0,3)} /^V:/{if(pkg==p) print pkg\" \"substr($0,3)}' ~/gitea-arm64-probe/arm64/apk-installed; done"),
    ("D06_diff_s6_entrypoint", "diff -r ~/gitea-arm64-probe/amd64/s6 ~/gitea-arm64-probe/arm64/s6 2>&1; echo diff_s6_rc=$?; echo '---'; diff ~/gitea-arm64-probe/amd64/entrypoint ~/gitea-arm64-probe/arm64/entrypoint 2>&1; echo diff_ep_rc=$?"),
    ("D07_passwd_group_arm64", "cat ~/gitea-arm64-probe/arm64/passwd 2>&1 | grep -E 'git|root'; echo '---'; cat ~/gitea-arm64-probe/arm64/group 2>&1 | grep -E 'git|root'"),
    ("D08_interpreter_check", "readelf -l ~/gitea-arm64-probe/arm64/gitea-app 2>&1 | grep -iE 'interpreter|static' ; echo grep_rc=$?; ldd ~/gitea-arm64-probe/arm64/gitea-app 2>&1; echo ldd_rc=$?"),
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
        stdin, stdout, stderr = client.exec_command(cmd, timeout=120)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        rc = stdout.channel.recv_exit_status()
        records.append({"phase": "C2", "label": label, "command": cmd,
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
