# -*- coding: utf-8 -*-
"""最终复核：默认态 batch 404、对象保留、时区细节、既有 PVC 对照。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5c-verify.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"
OID = "1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18"

COMMANDS = [
    ("batch_default_after_clean", f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u 'admin:{TOKEN}' -X POST '{BASE}/admin/lfs-demo.git/info/lfs/objects/batch' -H 'Content-Type: application/vnd.git-lfs+json' -H 'Accept: application/vnd.git-lfs+json' -d '{{\"operation\":\"upload\",\"transfers\":[\"basic\"],\"objects\":[{{\"oid\":\"{OID}\",\"size\":2048}}]}}'"),
    ("retained_object", "kubectl exec -n gitea gitea-0 -- sh -c 'find /data/git/lfs -type f -exec ls -la {} \\; 2>&1'"),
    ("tzdata_check", "kubectl exec -n gitea gitea-0 -- sh -c 'ls /usr/share/zoneinfo/Asia/Shanghai 2>&1; date; echo TZ=$TZ'"),
    ("app_log_timezone", "kubectl logs -n gitea gitea-0 --tail=20 2>&1 | head -n 12"),
    ("pvc_all_list", "kubectl get pvc -A 2>&1"),
    ("existing_ns_pods", "kubectl get pods -A 2>&1 | grep -v gitea | head -n 40"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
