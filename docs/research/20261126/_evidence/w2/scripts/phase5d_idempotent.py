# -*- coding: utf-8 -*-
"""交付 yaml 幂等性：上传后 apply，比对 live STS env 与清单一致。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5d-idempotent.txt")
if os.path.exists(RAW):
    os.remove(RAW)

cli = connect()
try:
    sftp = cli.open_sftp()
    sftp.put(os.path.join(HERE, "gitea-k3s.yaml"), "/home/raticat/gitea-deploy/gitea-k3s.yaml")
    sftp.close()
    r = run(cli, "kubectl apply -f /home/raticat/gitea-deploy/gitea-k3s.yaml 2>&1", timeout=120)
    print_result("apply_idempotent", r, RAW)

    r = run(cli, "kubectl get sts gitea -n gitea -o json | python3 -c \"import json,sys;d=json.load(sys.stdin);print([e['name'] for e in d['spec']['template']['spec']['containers'][0]['env']])\"", timeout=60)
    print_result("live_env_names", r, RAW)

    r = run(cli, "kubectl get pods,svc,pvc -n gitea 2>&1", timeout=60)
    print_result("final_state", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
