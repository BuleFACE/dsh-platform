# -*- coding: utf-8 -*-
"""Phase G2 — 修正 tar 路径匹配（无 ./ 前缀），重取模板目录、app/sbin 清单与完整 Config。"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("G07_templates_dir", "docker export gitea-arm64-probe | tar -tf - 2>/dev/null | grep -E '^etc/templates' | sort -u"),
    ("G08_app_dirs", "docker export gitea-arm64-probe | tar -tf - 2>/dev/null | grep -E '^(app|usr/local/bin|usr/sbin|data)/' | sort -u | head -40"),
    ("G09_config_json", "docker inspect -f '{{json .Config}}' gitea/gitea:28.4.0 2>&1 | python3 -m json.tool"),
    ("G10_data_in_layer", "docker export gitea-arm64-probe | tar -tf - 2>/dev/null | grep -E '^data' | sort -u | head -20; echo grep_rc=$?"),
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
        records.append({"phase": "G2", "label": label, "command": cmd,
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
