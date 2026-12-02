# -*- coding: utf-8 -*-
"""
LFS 实验 D2：用实测生效的开关 [server] LFS_START_SERVER=true 打开全局 LFS。
先清掉上一轮无效的 GITEA__lfs__ENABLED，再注入正确 env，重启后做 batch/push/落盘取证。
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-d3-enable-real.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"
BATCH = f"{BASE}/admin/lfs-demo.git/info/lfs/objects/batch"

cli = connect()
try:
    # 1. 取当前 STS env，重建列表：剔除无效 lfs.ENABLED，加入 server.LFS_START_SERVER
    r = run(cli, "kubectl get sts gitea -n gitea -o json", timeout=60)
    sts = json.loads(r["stdout"])
    container = [c for c in sts["spec"]["template"]["spec"]["containers"] if c["name"] == "gitea"][0]
    old_env = container.get("env", [])
    new_env = [e for e in old_env if e["name"] != "GITEA__lfs__ENABLED"]
    new_env.append({"name": "GITEA__server__LFS_START_SERVER", "value": "true"})
    patch = {"spec": {"template": {"spec": {"containers": [
        {"name": "gitea", "env": new_env}]}}}}
    patch_str = json.dumps(patch, ensure_ascii=False)
    r = run(cli, f"kubectl patch sts gitea -n gitea --type strategic -p '{patch_str}' 2>&1", timeout=60)
    print_result("patch_real_lfs", r, RAW)

    r = run(cli, "kubectl delete pod gitea-0 -n gitea 2>&1", timeout=60)
    print_result("delete_pod", r, RAW)

    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "echo \"tick=$i ready=$rd\"; "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result("wait_ready", r, RAW)

    # 2. app.ini 相关段
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -i -E \"lfs|jwt\" /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_lfs_real", r, RAW)

    # 3. batch 接口
    oid = "1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18"
    for op in ("upload", "download"):
        body = json.dumps({"operation": op, "transfers": ["basic"],
                           "objects": [{"oid": oid, "size": 2048}]})
        cmd = (f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u '{ADMIN}:{TOKEN}' "
               f"-X POST '{BATCH}' -H 'Content-Type: application/vnd.git-lfs+json' "
               f"-H 'Accept: application/vnd.git-lfs+json' -d '{body}'")
        r = run(cli, cmd, timeout=60)
        print_result(f"batch_{op}_real", r, RAW)

    # 4. 真实 push
    r = run(cli, "cd ~/lfs-demo && git push origin main 2>&1", timeout=120)
    print_result("git_push_real", r, RAW)

    # 5. 落盘
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'find /data/git/lfs /data/gitea/lfs -type f 2>&1 | head -n 30; echo ---; ls -laR /data/git/lfs 2>&1 | head -n 40'", timeout=60)
    print_result("remote_objects_real", r, RAW)

    # 6. DB 计量 + 日志
    r = run(cli, "kubectl exec -n gitea gitea-postgres-0 -- psql -U gitea -d gitea -c 'select name, lfs_size from repository;' 2>&1", timeout=60)
    print_result("db_lfs_size_real", r, RAW)
    r = run(cli, "kubectl logs -n gitea gitea-0 --tail=150 2>&1 | grep -i -E 'lfs|jwt|batch' | tail -n 30", timeout=60)
    print_result("logs_real", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
