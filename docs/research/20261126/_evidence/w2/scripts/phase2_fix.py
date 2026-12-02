# -*- coding: utf-8 -*-
"""阶段2 修正后重部署：INSTALL_LOCK 归位 [security]，遮蔽 openssh s6 服务。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase2-fix.txt")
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
        ("processes", "kubectl exec -n gitea -l app=gitea -- sh -c 'ps aux' 2>&1"),
        ("app_ini", "kubectl exec -n gitea gitea-0 -- sh -c 'cat /data/gitea/conf/app.ini' 2>&1"),
        ("http_login", "kubectl exec -n gitea gitea-0 -- sh -c 'wget -qO- -S http://127.0.0.1:3000/user/login 2>&1 | head -n 15'"),
        ("healthz", "kubectl exec -n gitea gitea-0 -- sh -c 'wget -qO- http://127.0.0.1:3000/api/healthz' 2>&1"),
        ("logs", "kubectl logs -n gitea gitea-0 2>&1 | head -n 120"),
    ]:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
