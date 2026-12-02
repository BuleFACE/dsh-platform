# -*- coding: utf-8 -*-
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-diag5.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("openssh_setup", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /etc/s6/openssh/setup'"),
    ("gitea_setup", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /etc/s6/gitea/setup'"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
