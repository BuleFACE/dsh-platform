# -*- coding: utf-8 -*-
"""
Phase C1 — arm64 取证：
1) 记录 pull 前 tag 状态；2) 直连 registry-1.docker.io 的 manifest inspect（预期网络超时，
   如实记录，不作为"无 arm64"证据）；3) 经 daemon mirror 拉取 --platform linux/arm64；
4) inspect/history 取证架构、层、大小、digest。不启动容器、不动既有资源。
"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("C01_pre_state", "docker images gitea/gitea 2>&1; echo '---'; docker inspect -f 'Id={{.Id}} Arch={{.Architecture}} Os={{.Os}} RepoDigests={{json .RepoDigests}}' gitea/gitea:28.4.0 2>&1"),
    ("C02_manifest_inspect_direct", "timeout 25 docker manifest inspect gitea/gitea:28.4.0 2>&1; echo rc=$?"),
    ("C03_pull_arm64", "docker pull --platform linux/arm64 gitea/gitea:28.4.0 2>&1; echo rc=$?"),
    ("C04_post_inspect", "docker inspect -f 'Id={{.Id}} Arch={{.Architecture}} Os={{.Os}} User=[{{.Config.User}}] Entrypoint={{json .Config.Entrypoint}} Cmd={{json .Config.Cmd}} Env={{json .Config.Env}} Volumes={{json .Config.Volumes}} RepoDigests={{json .RepoDigests}} Size={{.Size}}' gitea/gitea:28.4.0 2>&1"),
    ("C05_post_layers", "docker inspect -f 'Layers={{len .RootFS.Layers}}' gitea/gitea:28.4.0 2>&1; docker inspect -f '{{range .RootFS.Layers}}{{println .}}{{end}}' gitea/gitea:28.4.0 2>&1"),
    ("C06_history_arm64", "docker history gitea/gitea:28.4.0 --no-trunc --format '{{.Size}} | {{.CreatedBy}}' 2>&1"),
    ("C07_post_images", "docker images gitea/gitea 2>&1"),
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
        records.append({"phase": "C1", "label": label, "command": cmd,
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
