# -*- coding: utf-8 -*-
"""Phase H2 — 复核本地 Harbor 演练 tag 残留状态、本地悬空镜像、k3s 未被触碰的旁证。"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("H09_residual_harbor_tag", "curl -s -o /tmp/h_chk.out -w 'http=%{http_code}\\n' -u dev:Zsypp521! -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' http://192.168.66.10:30002/v2/myapps/gitea/manifests/28.4.0-arm64; echo body_head=; head -c 300 /tmp/h_chk.out; echo"),
    ("H10_dangling_images", "docker images -f dangling=true 2>&1 | head -20"),
    ("H11_containers_count", "docker ps -a -q 2>&1 | wc -l; docker ps -a --format '{{.Names}}' 2>&1 | head -30"),
    ("H12_no_k8s_change", "ls -la /etc/rancher/k3s 2>&1 | head; echo '---'; which kubectl crictl 2>&1; echo rc=$?"),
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
        records.append({"phase": "H2", "label": label, "command": cmd,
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
