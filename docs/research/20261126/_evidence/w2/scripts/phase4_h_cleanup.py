# -*- coding: utf-8 -*-
"""回滚收尾：清理 STS 中全部实验性 LFS env，恢复交付 yaml 基线；复核默认状态。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-h-cleanup.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"
OID = "1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18"
DROP = {"GITEA__lfs__ENABLED", "GITEA__server__LFS_START_SERVER"}

cli = connect()
try:
    r = run(cli, "kubectl get sts gitea -n gitea -o json", timeout=60)
    sts = json.loads(r["stdout"])
    c = [x for x in sts["spec"]["template"]["spec"]["containers"] if x["name"] == "gitea"][0]
    old_env = c.get("env", [])
    print_result("old_env_dump", {"command": "(sts json)", "exit_code": 0,
                                  "stdout": json.dumps([(e["name"], e.get("value", "<ref>")) for e in old_env], ensure_ascii=False, indent=2),
                                  "stderr": "", "duration_s": 0}, RAW)

    new_env = [e for e in old_env if e["name"] not in DROP]
    patch = {"spec": {"template": {"spec": {"containers": [{"name": "gitea", "env": new_env}]}}}}
    r = run(cli, f"kubectl patch sts gitea -n gitea --type strategic -p '{json.dumps(patch, ensure_ascii=False)}' 2>&1", timeout=60)
    print_result("patch_clean_baseline", r, RAW)

    run(cli, "kubectl delete pod gitea-0 -n gitea 2>&1", timeout=60)
    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result("wait_ready", r, RAW)

    r = run(cli, "kubectl exec -n gitea gitea-0 -- env | grep -i lfs || echo '(no LFS env in container)'", timeout=60)
    print_result("container_env_clean", r, RAW)
    r = run(cli, "kubectl get sts gitea -n gitea -o json | python3 -c \"import json,sys;d=json.load(sys.stdin);print([e['name'] for e in d['spec']['template']['spec']['containers'][0]['env']])\"", timeout=60)
    print_result("sts_env_clean", r, RAW)
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -i -E \"lfs|jwt\" /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_final", r, RAW)

    for repo in ("admin/lfs-demo", "admin/lfs-demo2"):
        b = json.dumps({"operation": "upload", "transfers": ["basic"], "objects": [{"oid": OID, "size": 2048}]})
        cmd = (f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u '{ADMIN}:{TOKEN}' "
               f"-X POST '{BASE}/{repo}.git/info/lfs/objects/batch' "
               f"-H 'Content-Type: application/vnd.git-lfs+json' -H 'Accept: application/vnd.git-lfs+json' -d '{b}'")
        r = run(cli, cmd, timeout=60)
        print_result(f"batch_final_{repo.split('/')[1]}", r, RAW)

    r = run(cli, "kubectl logs -n gitea gitea-0 --tail=120 2>&1 | grep -i -E 'lfs server|lfs storage' || echo '(no LFS startup log)'", timeout=60)
    print_result("logs_final", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
