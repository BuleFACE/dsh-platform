# -*- coding: utf-8 -*-
"""删除残留的旧 spec Pod，强制按新 StatefulSet 重建，再等待 Ready。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-recreate.txt")
if os.path.exists(RAW):
    os.remove(RAW)

cli = connect()
try:
    r = run(cli, "kubectl delete pod gitea-0 -n gitea 2>&1", timeout=60)
    print_result("delete_pod", r, RAW)

    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "ph=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.phase}' 2>/dev/null); "
            "echo \"tick=$i phase=$ph ready=$rd\"; "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result("wait_ready", r, RAW)

    for label, cmd in [
        ("pods", "kubectl get pods -n gitea -o wide 2>&1"),
        ("pvc", "kubectl get pvc -n gitea -o wide 2>&1"),
        ("describe_new_pod", "kubectl describe pod -n gitea -l app=gitea 2>&1 | grep -E 'Mounts|/data|ClaimName|Events|Warning|Normal|Image:' | head -n 30"),
        ("gitea_logs", "kubectl logs -n gitea -l app=gitea --tail=250 2>&1"),
    ]:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
