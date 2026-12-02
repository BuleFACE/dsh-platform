# -*- coding: utf-8 -*-
"""清掉 PVC 上 app.ini 的实验残留（备份后删除，由 env 在首启时重新生成），复核默认态。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5b-clean-appini.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"

cli = connect()
try:
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'cp /data/gitea/conf/app.ini /tmp/app.ini.residue.bak && rm /data/gitea/conf/app.ini && echo removed'", timeout=60)
    print_result("backup_remove_appini", r, RAW)

    run(cli, "kubectl delete pod gitea-0 -n gitea 2>&1", timeout=60)
    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result("wait_ready", r, RAW)

    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'cat /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_regenerated", r, RAW)

    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -i -E \"lfs|jwt|installation\" /data/gitea/conf/app.ini || echo \"(no lfs/jwt/installation lines)\"'", timeout=60)
    print_result("appini_stale_check", r, RAW)

    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' {BASE}/api/v1/user/repos", timeout=60)
    print_result("user_repos", r, RAW)

    r = run(cli, f"curl -s -o /dev/null -w 'login=%{{http_code}}\\n' {BASE}/user/login; curl -s {BASE}/api/healthz", timeout=60)
    print_result("http_final", r, RAW)

    r = run(cli, f"GIT_TERMINAL_PROMPT=0 git ls-remote http://admin:{TOKEN}@192.168.66.10:30083/admin/lfs-demo.git 2>&1", timeout=60)
    print_result("ls_remote_token", r, RAW)

    r = run(cli, "kubectl get svc gitea-postgres -n gitea -o wide 2>&1; kubectl describe svc gitea-postgres -n gitea 2>&1 | grep -E 'Type|Port|ClusterIP'", timeout=60)
    print_result("pg_svc", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
