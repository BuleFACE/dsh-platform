# -*- coding: utf-8 -*-
"""核查镜像内 s6/openssh 启动方式与可禁用手段。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-diag4.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("s6_tree", "kubectl exec -n gitea gitea-0 -- sh -c 'ls -la /etc/s6/ 2>&1; echo ---; ls -la /etc/s6/openssh/ 2>&1; echo ---; ls -la /etc/s6/gitea/ 2>&1'"),
    ("openssh_run", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /etc/s6/openssh/run 2>&1'"),
    ("gitea_run", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /etc/s6/gitea/run 2>&1'"),
    ("entrypoint", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /usr/bin/entrypoint 2>&1 | head -n 120'"),
    ("grep_ssh_env", "kubectl exec -n gitea gitea-0 -- sh -c 'grep -rn DISABLE_SSH /etc/s6/ /usr/bin/entrypoint 2>&1 | head -n 20'"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
