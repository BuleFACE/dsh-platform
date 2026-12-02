# -*- coding: utf-8 -*-
"""阶段2 重 apply：修复 StatefulSet 卷引用后重新部署并等待 Ready。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-reapply.txt")
if os.path.exists(RAW):
    os.remove(RAW)
LOCAL_YAML = os.path.join(HERE, "gitea-k3s.yaml")
REMOTE_YAML = "/home/raticat/gitea-deploy/gitea-k3s.yaml"

cli = connect()
try:
    sftp = cli.open_sftp()
    sftp.put(LOCAL_YAML, REMOTE_YAML)
    sftp.close()
    print_result("upload", {"command": f"sftp put -> {REMOTE_YAML}", "exit_code": 0,
                            "stdout": "", "stderr": "", "duration_s": 0}, RAW)

    r = run(cli, f"kubectl apply -f {REMOTE_YAML} 2>&1", timeout=120)
    print_result("apply", r, RAW)

    wait = ("for i in $(seq 1 36); do "
            "rd=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.containerStatuses[0].ready}' 2>/dev/null); "
            "ph=$(kubectl get pod -n gitea -l app=gitea -o jsonpath='{.items[0].status.phase}' 2>/dev/null); "
            "echo \"tick=$i phase=$ph ready=$rd\"; "
            "if [ \"$rd\" = \"true\" ]; then exit 0; fi; sleep 5; done; exit 1")
    r = run(cli, wait, timeout=240)
    print_result("wait_gitea_ready", r, RAW)

    for label, cmd in [
        ("pods_final", "kubectl get pods -n gitea -o wide 2>&1"),
        ("pvc_final", "kubectl get pvc -n gitea -o wide 2>&1"),
        ("svc_final", "kubectl get svc -n gitea 2>&1"),
        ("gitea_logs", "kubectl logs -n gitea -l app=gitea --tail=250 2>&1"),
    ]:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
