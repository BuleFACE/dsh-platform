# -*- coding: utf-8 -*-
"""Phase G — 麒麟 V10 影响面补充：musl 动态链接器、模板目录、镜像配置 cap/安全选项、目录落点。"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("G01_musl_linker", "docker export gitea-arm64-probe | tar -tf - 2>/dev/null | grep -E 'ld-musl|lib/.*\\.so' | sort -u | head -30"),
    ("G02_templates_dir", "docker export gitea-arm64-probe | tar -tf - 2>/dev/null | grep -E '^\\./etc/templates' | head -20"),
    ("G03_config_caps", "docker inspect -f 'CapAdd={{json .Config.CapAdd}} CapDrop={{json .Config.CapDrop}} SecurityOpt={{json .Config.SecurityOpt}} User=[{{.Config.User}}]' gitea/gitea:28.4.0 2>&1"),
    ("G04_app_dirs", "docker export gitea-arm64-probe | tar -tf - 2>/dev/null | grep -E '^\\./(app|usr/local/bin|usr/sbin|data)' | sort -u | head -30"),
    ("G05_sbin_binaries", "docker export gitea-arm64-probe | tar -tf - 2>/dev/null | grep -E '^\\./usr/sbin/' | sort -u | head -30"),
    ("G06_busybox_musl_check", "docker cp gitea-arm64-probe:/bin/busybox ~/gitea-arm64-probe/arm64/busybox 2>&1; echo rc=$?; readelf -l ~/gitea-arm64-probe/arm64/busybox 2>&1 | grep -i interpreter; file ~/gitea-arm64-probe/arm64/busybox 2>&1"),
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
        records.append({"phase": "G", "label": label, "command": cmd,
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
