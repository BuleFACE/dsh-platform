# -*- coding: utf-8 -*-
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-diag2.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("describe_pod", "kubectl describe pod gitea-0 -n gitea 2>&1 | tail -n 40"),
    ("describe_pvc", "kubectl describe pvc gitea-data-gitea-0 -n gitea 2>&1 | tail -n 25"),
    ("sts_yaml_check", "kubectl get sts gitea -n gitea -o yaml 2>&1 | grep -A 12 'volumeClaimTemplates\\|volumeMounts'"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
