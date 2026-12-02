# -*- coding: utf-8 -*-
"""修正：vct 名、env 值、containerd 镜像与架构复核。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5f-live-diff2.txt")
if os.path.exists(RAW):
    os.remove(RAW)

P = ("import json,sys\n"
     "d=json.load(sys.stdin)\n"
     "c=d['spec']['template']['spec']['containers'][0]\n"
     "print('mounts=',[m['name'] for m in c['volumeMounts']])\n"
     "print('vct=',[v['metadata']['name'] for v in d['spec']['volumeClaimTemplates']])\n"
     "print('env=')\n"
     "for e in c['env']:\n"
     "    val=e.get('value') or ('secret:'+e.get('valueFrom',{}).get('secretKeyRef',{}).get('key','?'))\n"
     "    print(' ', e['name'], '=', val)\n")

cli = connect()
try:
    r = run(cli, f"kubectl get sts gitea -n gitea -o json | python3 -c '{P}'", timeout=60)
    print_result("gitea_spec2", r, RAW)
    r = run(cli, f"kubectl get sts gitea-postgres -n gitea -o json | python3 -c '{P}'", timeout=60)
    print_result("pg_spec2", r, RAW)
    r = run(cli, "k3s ctr -n k8s.io images ls 2>&1 | grep -E 'gitea|postgres' || true", timeout=60)
    print_result("ctr_images", r, RAW)
    r = run(cli, "kubectl exec -n gitea gitea-0 -- uname -m; kubectl exec -n gitea gitea-postgres-0 -- uname -m", timeout=60)
    print_result("uname", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
