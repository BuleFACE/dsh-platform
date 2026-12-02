# -*- coding: utf-8 -*-
"""诊断：容器内 env、生成的 app.ini、进程、DB 连通性、路由 404。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-diag3.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("gitea_env", "kubectl exec -n gitea gitea-0 -- env 2>&1 | grep -E 'GITEA|TZ|DATABASE' | sort"),
    ("app_ini", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /data/gitea/conf/app.ini 2>&1'"),
    ("processes", "kubectl exec -n gitea gitea-0 -- sh -c 'ps aux 2>&1 || ps -ef'"),
    ("http_probe", "kubectl exec -n gitea gitea-0 -- sh -c 'wget -qO- -S http://127.0.0.1:3000/ 2>&1 | head -n 30; echo ===; wget -qO- -S http://127.0.0.1:3000/user/login 2>&1 | head -n 20; echo ===; wget -qO- http://127.0.0.1:3000/api/healthz 2>&1'"),
    ("pg_conn", "kubectl exec -n gitea gitea-postgres-0 -- psql -U gitea -d gitea -c 'select version();' 2>&1"),
    ("full_logs", "kubectl logs -n gitea gitea-0 2>&1 | head -n 120"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
