# -*- coding: utf-8 -*-
"""
Phase B1 — 在拉取 arm64 覆盖 tag 之前，先固化现有 amd64 28.4.0 的取证：
inspect/history/digest、create 容器、导出 entrypoint 与 gitea 二进制，
file/readelf 记录 amd64 ELF。不启动容器、不运行二进制、不动既有资源。
"""
import json, os, sys, traceback
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("B01_mkdir", "mkdir -p ~/gitea-arm64-probe/amd64 ~/gitea-arm64-probe/arm64 && ls -ld ~/gitea-arm64-probe"),
    ("B02_inspect_full", "docker inspect gitea/gitea:28.4.0 2>&1"),
    ("B03_inspect_fields", "docker inspect -f 'Arch={{.Architecture}} Os={{.Os}} User=[{{.Config.User}}] Entrypoint={{json .Config.Entrypoint}} Cmd={{json .Config.Cmd}} WorkingDir={{.Config.WorkingDir}} Volumes={{json .Config.Volumes}} Exposed={{json .Config.ExposedPorts}}' gitea/gitea:28.4.0 2>&1"),
    ("B04_repodigests", "docker inspect -f '{{json .RepoDigests}} | RepoTags={{json .RepoTags}} | Id={{.Id}} | Size={{.Size}}' gitea/gitea:28.4.0 2>&1"),
    ("B05_history", "docker history gitea/gitea:28.4.0 --no-trunc --format '{{.Size}} | {{.CreatedBy}}' 2>&1"),
    ("B06_create_amd64", "docker create --name gitea-amd64-probe gitea/gitea:28.4.0 2>&1; echo rc=$?"),
    ("B07_export_list", "docker export gitea-amd64-probe | tar -tf - 2>/dev/null | grep -E 'bin/gitea$|/gitea$|entrypoint|/data$|^\\./data/' | sort -u | head -40"),
    ("B08_copy_amd64", "docker cp gitea-amd64-probe:/usr/local/bin/gitea ~/gitea-arm64-probe/amd64/gitea 2>&1; echo rc1=$?; docker cp gitea-amd64-probe:/app/gitea/gitea ~/gitea-arm64-probe/amd64/gitea-app 2>&1; echo rc2=$?; docker cp gitea-amd64-probe:/usr/bin/entrypoint ~/gitea-arm64-probe/amd64/entrypoint 2>&1; echo rc3=$?; ls -l ~/gitea-arm64-probe/amd64/"),
    ("B09_file_readelf_amd64", "command -v file readelf; echo '---'; file ~/gitea-arm64-probe/amd64/gitea 2>&1; echo '---'; readelf -h ~/gitea-arm64-probe/amd64/gitea 2>&1 | head -20"),
    ("B10_entrypoint_head", "sed -n '1,100p' ~/gitea-arm64-probe/amd64/entrypoint 2>&1"),
    ("B11_os_release_data", "docker export gitea-amd64-probe | tar -xO - ./etc/os-release 2>/dev/null; echo '---DATA---'; docker export gitea-amd64-probe | tar -tf - 2>/dev/null | grep -E '^\\./data' | head -20"),
    ("B12_ldd_amd64", "ldd ~/gitea-arm64-probe/amd64/gitea 2>&1; echo rc=$?"),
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
        records.append({"phase": "B1", "label": label, "command": cmd,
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
