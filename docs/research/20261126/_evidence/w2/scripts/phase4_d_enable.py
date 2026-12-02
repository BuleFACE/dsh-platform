# -*- coding: utf-8 -*-
"""
LFS 实验 D：显式打开全局 LFS（临时 patch StatefulSet 注入
GITEA__lfs__ENABLED=true），重启后核验：app.ini、batch 接口、真实 push、
对象落盘、LFS JWT secret 表现。交付 yaml 保持默认不含该 env。
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-d-enable.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"
BATCH = f"{BASE}/admin/lfs-demo.git/info/lfs/objects/batch"

cli = connect()
try:
    # 1. 临时 patch：注入全局 LFS 开关
    patch = ('[{"op":"add","path":"/spec/template/spec/containers/0/env/-",'
             '"value":{"name":"GITEA__lfs__ENABLED","value":"true"}}]')
    r = run(cli, f"kubectl patch sts gitea -n gitea --type=json -p '{patch}' 2>&1", timeout=60)
    print_result("patch_enable_lfs", r, RAW)

    r = run(cli, "kubectl delete pod gitea-0 -n gitea 2>&1", timeout=60)
    print_result("delete_pod", r, RAW)

    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "echo \"tick=$i ready=$rd\"; "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result("wait_ready", r, RAW)

    # 2. app.ini [lfs] 段与安全段 JWT
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'sed -n \"/\\[lfs\\]/,/^\\[/p\" /data/gitea/conf/app.ini; echo ===; grep -n -i jwt /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_lfs_on", r, RAW)

    # 3. batch 接口（upload/download）
    oid = "1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18"
    for op in ("upload", "download"):
        body = json.dumps({"operation": op, "transfers": ["basic"],
                           "objects": [{"oid": oid, "size": 2048}]})
        cmd = (f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u '{ADMIN}:{TOKEN}' "
               f"-X POST '{BATCH}' -H 'Content-Type: application/vnd.git-lfs+json' "
               f"-H 'Accept: application/vnd.git-lfs+json' -d '{body}'")
        r = run(cli, cmd, timeout=60)
        print_result(f"batch_{op}_on", r, RAW)

    # 4. 真实 push
    r = run(cli, "cd ~/lfs-demo && git push origin main 2>&1", timeout=120)
    print_result("git_push_lfs_on", r, RAW)

    # 5. 远端对象落盘
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'find /data/git/lfs -type f 2>&1 | head -n 30; echo ---; ls -laR /data/git/lfs 2>&1 | head -n 40'", timeout=60)
    print_result("remote_objects_on", r, RAW)

    # 6. 库内 lfs_size 与日志
    r = run(cli, "kubectl exec -n gitea gitea-postgres-0 -- psql -U gitea -d gitea -c 'select name, lfs_size from repository;' 2>&1", timeout=60)
    print_result("db_lfs_size", r, RAW)
    r = run(cli, "kubectl logs -n gitea gitea-0 --tail=120 2>&1 | grep -i -E 'lfs|jwt|batch' | tail -n 30", timeout=60)
    print_result("logs_lfs_on", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
