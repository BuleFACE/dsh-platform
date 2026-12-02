# -*- coding: utf-8 -*-
"""阶段2 apply：SFTP 上传 gitea-k3s.yaml 到 VM ~/gitea-deploy/，kubectl apply，
随后采集 Pod/Service/PVC 初始状态与首批日志。"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-apply.txt")
if os.path.exists(RAW):
    os.remove(RAW)

LOCAL_YAML = os.path.join(HERE, "gitea-k3s.yaml")
REMOTE_DIR = "/home/raticat/gitea-deploy"
REMOTE_YAML = REMOTE_DIR + "/gitea-k3s.yaml"

cli = connect()
try:
    cli.exec_command(f"mkdir -p {REMOTE_DIR}")[1].channel.recv_exit_status()
    sftp = cli.open_sftp()
    sftp.put(LOCAL_YAML, REMOTE_YAML)
    sftp.close()
    print_result("upload", {"command": f"sftp put {LOCAL_YAML} -> {REMOTE_YAML}",
                            "exit_code": 0, "stdout": "", "stderr": ""}, RAW)

    steps = [
        ("apply", f"kubectl apply -f {REMOTE_YAML} 2>&1"),
        ("sleep_10", "sleep 10"),
        ("get_all", "kubectl get all -n gitea -o wide 2>&1"),
        ("get_pvc", "kubectl get pvc -n gitea 2>&1"),
        ("get_svc", "kubectl get svc -n gitea 2>&1"),
    ]
    for label, cmd in steps:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, raw_file=RAW)

    # 等待 gitea Pod Ready，最长 150s
    wait = ("for i in $(seq 1 30); do "
            "st=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.phase}' 2>/dev/null); "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "echo \"tick=$i phase=$st ready=$rd\"; "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=180)
    print_result("wait_gitea_ready", r, raw_file=RAW)

    for label, cmd in [
        ("pods_final", "kubectl get pods -n gitea -o wide 2>&1"),
        ("pvc_final", "kubectl get pvc -n gitea 2>&1"),
        ("gitea_logs", "kubectl logs -n gitea -l app=gitea --tail=200 2>&1"),
        ("pg_logs", "kubectl logs -n gitea -l app=gitea-postgres --tail=80 2>&1"),
    ]:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
