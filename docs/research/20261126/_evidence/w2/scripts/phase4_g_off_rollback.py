# -*- coding: utf-8 -*-
"""
LFS 实验 G：显式全局关（LFS_START_SERVER=false）→ 取证 → 回滚到默认部署状态。
另：补做 repo2 带 Accept 头的 batch（全局开期间）。
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-g-off-rollback.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"
OID = "1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18"


def fetch_env(cli):
    r = run(cli, "kubectl get sts gitea -n gitea -o json", timeout=60)
    sts = json.loads(r["stdout"])
    c = [x for x in sts["spec"]["template"]["spec"]["containers"] if x["name"] == "gitea"][0]
    return c.get("env", [])


def apply_env(cli, new_env, label):
    patch = {"spec": {"template": {"spec": {"containers": [
        {"name": "gitea", "env": new_env}]}}}}
    r = run(cli, f"kubectl patch sts gitea -n gitea --type strategic -p '{json.dumps(patch, ensure_ascii=False)}' 2>&1", timeout=60)
    print_result(label, r, RAW)
    run(cli, "kubectl delete pod gitea-0 -n gitea 2>&1", timeout=60)
    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result(label + "_wait", r, RAW)


def batch(cli, repo, op="upload"):
    b = json.dumps({"operation": op, "transfers": ["basic"], "objects": [{"oid": OID, "size": 2048}]})
    cmd = (f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u '{ADMIN}:{TOKEN}' "
           f"-X POST '{BASE}/{repo}.git/info/lfs/objects/batch' "
           f"-H 'Content-Type: application/vnd.git-lfs+json' -H 'Accept: application/vnd.git-lfs+json' -d '{b}'")
    return run(cli, cmd, timeout=60)


cli = connect()
try:
    # 0. repo2 补测（全局开）
    r = batch(cli, "admin/lfs-demo2")
    print_result("repo2_batch_on_fullheader", r, RAW)

    # 1. 显式全局关
    env = fetch_env(cli)
    env = [e for e in env if e["name"] != "GITEA__server__LFS_START_SERVER"]
    env.append({"name": "GITEA__server__LFS_START_SERVER", "value": "false"})
    apply_env(cli, env, "patch_explicit_off")

    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -i -E \"lfs|jwt\" /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_off", r, RAW)
    for repo in ("admin/lfs-demo", "admin/lfs-demo2"):
        r = batch(cli, repo)
        print_result(f"batch_off_{repo.split('/')[1]}", r, RAW)
    r = run(cli, "cd ~/lfs-demo && git push origin main 2>&1", timeout=120)
    print_result("push_off", r, RAW)
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'find /data/git/lfs -type f 2>&1; ls -la /data/git/lfs 2>&1'", timeout=60)
    print_result("objects_retained_off", r, RAW)
    r = run(cli, "kubectl logs -n gitea gitea-0 --tail=120 2>&1 | grep -i -E 'lfs server|lfs storage|LFS server' || echo '(no LFS startup log)'", timeout=60)
    print_result("logs_off", r, RAW)

    # 2. 回滚：移除 LFS_START_SERVER env，回到交付 yaml 默认状态
    env = fetch_env(cli)
    env = [e for e in env if e["name"] != "GITEA__server__LFS_START_SERVER"]
    apply_env(cli, env, "patch_rollback_default")

    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -i -E \"lfs|jwt\" /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_rollback", r, RAW)
    for repo in ("admin/lfs-demo", "admin/lfs-demo2"):
        r = batch(cli, repo)
        print_result(f"batch_rollback_{repo.split('/')[1]}", r, RAW)
    r = run(cli, "kubectl exec -n gitea gitea-0 -- env | grep -i lfs || echo '(no LFS env in container)'", timeout=60)
    print_result("container_env_rollback", r, RAW)
    r = run(cli, "kubectl get sts gitea -n gitea -o json | python3 -c \"import json,sys;d=json.load(sys.stdin);print([e['name'] for e in d['spec']['template']['spec']['containers'][0]['env']])\"", timeout=60)
    print_result("sts_env_final", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
