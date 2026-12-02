# -*- coding: utf-8 -*-
"""
Phase A — 基线只读探测（不部署、不改 k8s、不动既有镜像/容器/PVC/命名空间）。
连接测试 VM 192.168.66.10 (Debian13 x86_64)，采集身份、磁盘、docker 版本/镜像源、
既有 gitea 镜像与容器、k3s containerd 只读镜像清单。结果追加写入 raw.json。
"""
import json, os, socket, sys, traceback
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")

HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("A01_identity", "id; echo '---'; uname -a; echo '---'; uname -m; echo '---'; cat /etc/os-release"),
    ("A02_disk_mem", "df -h / /var /tmp 2>&1; echo '---'; free -h"),
    ("A03_docker_version", "docker version 2>&1 | head -40; echo rc=$?"),
    ("A04_docker_mirrors", "docker info 2>&1 | grep -iE -A6 'registry|mirror|insecure'"),
    ("A05_docker_images_all", "docker images 2>&1"),
    ("A06_docker_images_gitea", "docker images | grep -i gitea; echo grep_rc=$?"),
    ("A07_docker_ps", "docker ps -a 2>&1"),
    ("A08_sudo_check", "sudo -n true 2>&1; echo sudo_rc=$?"),
    ("A09_k3s_containerd_images", "sudo -n crictl --runtime-endpoint unix:///run/k3s/containerd/containerd.sock images 2>&1 | head -60; echo rc=$?"),
    ("A10_tmp_dir", "ls -ld ~/gitea-arm64-probe 2>&1; echo rc=$?; ls -la ~ 2>&1 | head -30"),
    ("A11_listening_ports", "ss -tlnp 2>&1 | head -40"),
]


def load_raw():
    if os.path.exists(RAW):
        with open(RAW, "r", encoding="utf-8") as f:
            return json.load(f)
    return []


def main():
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(HOST, port=PORT, username=USER, password=PWD, timeout=15,
                       allow_agent=False, look_for_keys=False)
    except Exception as e:
        detail = {"exc_type": type(e).__name__, "message": str(e),
                  "repr": repr(e), "traceback": traceback.format_exc()}
        print("CONNECT_ERROR:", detail["exc_type"], detail["message"])
        with open(RAW, "w", encoding="utf-8") as f:
            json.dump([{"connect_error": detail}], f, ensure_ascii=False, indent=2)
        sys.exit(2)

    records = load_raw()
    for label, cmd in COMMANDS:
        stdin, stdout, stderr = client.exec_command(cmd, timeout=60)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        rc = stdout.channel.recv_exit_status()
        records.append({"phase": "A", "label": label, "command": cmd,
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
