# -*- coding: utf-8 -*-
"""阶段5：最终状态全面取证（状态/落盘/属主/时区/非root/挂载/既有资源未触碰）。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5-final.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"

COMMANDS = [
    ("pods_svc_pvc", "kubectl get pods,svc,pvc -n gitea -o wide 2>&1"),
    ("pg_svc_type", "kubectl get svc gitea-postgres -n gitea -o jsonpath='{.type} {.spec.ports}' 2>&1; echo"),
    ("pod_mounts", "kubectl describe pod gitea-0 -n gitea 2>&1 | sed -n '/Mounts:/,/Conditions:/p'"),
    ("pod_volumes", "kubectl describe pod gitea-0 -n gitea 2>&1 | sed -n '/Volumes:/,/QoS/p'"),
    ("pvc_host_path", "kubectl get pvc -n gitea -o jsonpath='{range .items[*]}{.metadata.name}{\" -> \"}{.spec.storageClassName}{\" pv=\"}{.spec.volumeName}{\"\\n\"}{end}' 2>&1"),
    ("host_storage_dir", "echo pp521 | sudo -S ls -la /var/lib/rancher/k3s/storage/ 2>&1 | grep -i gitea"),
    ("container_time", "kubectl exec -n gitea gitea-0 -- sh -c 'date; cat /etc/timezone 2>/dev/null; echo TZ=$TZ' 2>&1"),
    ("process_user", "kubectl exec -n gitea gitea-0 -- sh -c 'ps aux; echo ---; id git; echo ---; id' 2>&1"),
    ("http_checks", f"curl -s -o /dev/null -w 'login=%{{http_code}} ' {BASE}/user/login; curl -s {BASE}/api/healthz; echo; curl -s -o /dev/null -w 'version=%{{http_code}}\\n' {BASE}/api/v1/version"),
    ("repos_list", f"curl -s -u '{ADMIN}:{PWD}' {BASE}/api/v1/admin/repos 2>&1 | python3 -c \"import json,sys;d=json.load(sys.stdin);print([(r['full_name'],r['private'],r['empty']) for r in d])\""),
    ("app_ini_full", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /data/gitea/conf/app.ini' 2>&1"),
    ("namespaces_untouched", "kubectl get ns 2>&1"),
    ("pvc_count_untouched", "kubectl get pvc -A 2>&1 | tail -n +2 | wc -l; kubectl get pvc -A 2>&1 | grep -c gitea"),
    ("git_ls_remote", f"GIT_TERMINAL_PROMPT=0 git ls-remote http://{ADMIN}:{PWD}@192.168.66.10:30083/admin/lfs-demo.git 2>&1"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
