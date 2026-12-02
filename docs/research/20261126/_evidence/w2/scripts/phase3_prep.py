# -*- coding: utf-8 -*-
"""阶段3前置：进程核查、NodePort 外部可达性、版本、安装 git-lfs。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase3-prep.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("processes", "kubectl exec -n gitea gitea-0 -- ps aux 2>&1"),
    ("host_nodeport", "curl -s -o /dev/null -w 'login_http=%{http_code}\\n' http://192.168.66.10:30083/user/login; curl -s http://192.168.66.10:30083/api/healthz; echo; curl -s -o /dev/null -w 'version_http=%{http_code}\\n' http://192.168.66.10:30083/api/v1/version"),
    ("gitea_version", "kubectl exec -n gitea gitea-0 -- gitea --version 2>&1"),
    ("install_git_lfs", "echo pp521 | sudo -S apt-get install -y git-lfs 2>&1 | tail -n 20"),
    ("git_lfs_version", "git-lfs --version 2>&1"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        timeout = 300 if label == "install_git_lfs" else 60
        r = run(cli, cmd, timeout=timeout)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
