# -*- coding: utf-8 -*-
"""
Phase D — 本地 Harbor(192.168.66.10:30002) 单架构推进演练 + docker save 单架构清单验证。
仅使用 docker daemon 侧；不触碰 k3s/containerd、不部署服务。演练后清理本地 tag 与 tar。
"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("E01_disk_before", "df -h / | tail -1"),
    ("E02_login_local_harbor", "echo 'Zsypp521!' | docker login 192.168.66.10:30002 -u dev --password-stdin 2>&1; echo rc=$?"),
    ("E03_tag_local", "docker tag gitea/gitea:28.4.0 192.168.66.10:30002/myapps/gitea:28.4.0-arm64 2>&1; echo rc=$?; docker images | grep gitea"),
    ("E04_push_local_harbor", "docker push 192.168.66.10:30002/myapps/gitea:28.4.0-arm64 2>&1; echo rc=$?"),
    ("E05_manifest_from_harbor", "timeout 30 docker manifest inspect 192.168.66.10:30002/myapps/gitea:28.4.0-arm64 2>&1; echo rc=$?"),
    ("E06_save_single_arch", "docker save gitea/gitea:28.4.0 -o ~/gitea-arm64-probe/gitea-28.4.0-arm64.tar 2>&1; echo rc=$?; ls -l ~/gitea-arm64-probe/gitea-28.4.0-arm64.tar"),
    ("E07_save_manifest_json", "tar -xOf ~/gitea-arm64-probe/gitea-28.4.0-arm64.tar manifest.json 2>&1; echo '---config arch---'; CFG=$(tar -xOf ~/gitea-arm64-probe/gitea-28.4.0-arm64.tar manifest.json | python3 -c 'import sys,json;print(json.load(sys.stdin)[0][\"Config\"])'); echo config=$CFG; tar -xOf ~/gitea-arm64-probe/gitea-28.4.0-arm64.tar $CFG | python3 -c 'import sys,json;c=json.load(sys.stdin);print(\"architecture=\",c[\"architecture\"],\"os=\",c[\"os\"],\"User=\",repr(c[\"config\"].get(\"User\")),\"Entrypoint=\",c[\"config\"].get(\"Entrypoint\"))'"),
    ("E08_tool_check", "command -v skopeo 2>&1; echo skopeo_rc=$?; docker buildx version 2>&1; echo buildx_rc=$?"),
    ("E09_cleanup_tar", "rm -f ~/gitea-arm64-probe/gitea-28.4.0-arm64.tar && echo tar_removed; df -h / | tail -1"),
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
        stdin, stdout, stderr = client.exec_command(cmd, timeout=300)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        rc = stdout.channel.recv_exit_status()
        records.append({"phase": "D", "label": label, "command": cmd,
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
