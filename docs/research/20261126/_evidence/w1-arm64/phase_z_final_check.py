# -*- coding: utf-8 -*-
"""Phase Z — 收尾后只读复核：28.4.0 架构、探针容器残留、磁盘。"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("Z01_final_images", "docker images gitea/gitea 2>&1; echo '---'; docker inspect -f '28.4.0: Id={{.Id}} Arch={{.Architecture}} Size={{.Size}}' gitea/gitea:28.4.0 2>&1"),
    ("Z02_final_probe_containers", "docker ps -a --filter name=gitea- --format '{{.Names}} | {{.Image}} | {{.Status}}' 2>&1; echo '(空=已清)'"),
    ("Z03_final_disk", "df -h / | tail -1"),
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
        stdin, stdout, stderr = client.exec_command(cmd, timeout=60)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        rc = stdout.channel.recv_exit_status()
        records.append({"phase": "Z", "label": label, "command": cmd,
                        "exit_code": rc, "stdout": out, "stderr": err})
        print(f"===== {label} (rc={rc}) =====")
        print(out, end="")
        if err:
            print("[stderr]", err, end="")
    client.close()
    with open(RAW, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)
    print("DONE, records:", len(records))


if __name__ == "__main__":
    main()
