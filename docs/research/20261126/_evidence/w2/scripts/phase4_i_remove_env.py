# -*- coding: utf-8 -*-
"""用 JSON patch 按数组下标移除两个残留 LFS env（strategic merge 不会删 env 项）。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-i-remove-env.txt")
if os.path.exists(RAW):
    os.remove(RAW)

DROP = {"GITEA__lfs__ENABLED", "GITEA__server__LFS_START_SERVER"}

cli = connect()
try:
    r = run(cli, "kubectl get sts gitea -n gitea -o json", timeout=60)
    sts = json.loads(r["stdout"])
    env = sts["spec"]["template"]["spec"]["containers"][0]["env"]
    idxs = [i for i, e in enumerate(env) if e["name"] in DROP]
    print_result("drop_indexes", {"command": "(sts json)", "exit_code": 0,
                                  "stdout": f"indexes={idxs} names={[env[i]['name'] for i in idxs]}",
                                  "stderr": "", "duration_s": 0}, RAW)
    # 倒序 remove，避免下标漂移
    ops = [{"op": "remove", "path": f"/spec/template/spec/containers/0/env/{i}"} for i in sorted(idxs, reverse=True)]
    r = run(cli, f"kubectl patch sts gitea -n gitea --type=json -p '{json.dumps(ops)}' 2>&1", timeout=60)
    print_result("json_patch_remove", r, RAW)

    run(cli, "kubectl delete pod gitea-0 -n gitea 2>&1", timeout=60)
    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result("wait_ready", r, RAW)

    r = run(cli, "kubectl exec -n gitea gitea-0 -- env | grep -i lfs || echo '(no LFS env in container)'", timeout=60)
    print_result("container_env_final", r, RAW)
    r = run(cli, "kubectl get sts gitea -n gitea -o json | python3 -c \"import json,sys;d=json.load(sys.stdin);print([e['name'] for e in d['spec']['template']['spec']['containers'][0]['env']])\"", timeout=60)
    print_result("sts_env_final", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
