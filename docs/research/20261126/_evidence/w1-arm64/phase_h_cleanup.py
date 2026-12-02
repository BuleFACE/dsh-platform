# -*- coding: utf-8 -*-
"""
Phase H — 收尾清理与状态恢复（只动本次自建的探针容器/演练 tag/临时大文件）：
1) 记录清理前状态；2) 删自建探针容器；3) 删本地 Harbor 演练 tag（本地 docker 侧 + 尝试 Harbor API）；
4) pull --platform linux/amd64 恢复 28.4.0；5) 删 VM 上解出的大 ELF；6) 复核最终状态。
不删除既有镜像/容器/PVC/命名空间，不执行任何 kubectl/crictl 变更。
"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("H01_pre_state", "echo '== images =='; docker images gitea/gitea 2>&1; echo '== our probe containers =='; docker ps -a --filter name=gitea- --format '{{.Names}} | {{.Image}} | {{.Status}}' 2>&1; echo '== disk =='; df -h / | tail -1"),
    ("H02_remove_probe_containers", "docker rm gitea-amd64-probe gitea-arm64-probe 2>&1; echo rc=$?"),
    ("H03_untag_local_harbor", "docker rmi 192.168.66.10:30002/myapps/gitea:28.4.0-arm64 2>&1; echo rc=$?"),
    ("H04_harbor_api_delete_tag", "curl -s -o /tmp/h_del.out -w 'http=%{http_code}\\n' -u dev:Zsypp521! -X DELETE http://192.168.66.10:30002/v2.0/projects/myapps/repositories/gitea/tags/28.4.0-arm64; echo body=; cat /tmp/h_del.out; echo"),
    ("H05_restore_amd64", "docker pull --platform linux/amd64 gitea/gitea:28.4.0 2>&1; echo rc=$?"),
    ("H06_verify_amd64", "docker inspect -f 'Id={{.Id}} Arch={{.Architecture}} Os={{.Os}} RepoDigests={{json .RepoDigests}} Size={{.Size}}' gitea/gitea:28.4.0 2>&1"),
    ("H07_clean_big_elfs", "rm -f ~/gitea-arm64-probe/amd64/gitea-app ~/gitea-arm64-probe/arm64/gitea-app ~/gitea-arm64-probe/arm64/busybox && echo big_elfs_removed; ls -lR ~/gitea-arm64-probe/ 2>&1 | head -40"),
    ("H08_post_state", "echo '== images gitea =='; docker images gitea/gitea 2>&1; echo '== any gitea probe container left =='; docker ps -a --filter name=gitea- --format '{{.Names}} | {{.Image}} | {{.Status}}' 2>&1; echo '(空=已清)'; echo '== disk =='; df -h / | tail -1"),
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
        records.append({"phase": "H", "label": label, "command": cmd,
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
