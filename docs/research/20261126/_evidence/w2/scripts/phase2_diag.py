# -*- coding: utf-8 -*-
"""诊断 gitea-0 Pending 与 PVC Pending 原因。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-diag.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("describe_pvc_gitea", "kubectl describe pvc gitea-data-gitea-0 -n gitea 2>&1"),
    ("describe_pod_gitea", "kubectl describe pod gitea-0 -n gitea 2>&1 | tail -n 60"),
    ("pvc_all", "kubectl get pvc -n gitea -o wide 2>&1"),
    ("localpath_logs", "kubectl logs -n kube-system -l app=local-path-provisioner --tail=60 2>&1"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
