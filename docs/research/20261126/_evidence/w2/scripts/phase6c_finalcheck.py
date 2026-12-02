# -*- coding: utf-8 -*-
"""收口终检：live STS/Service/Pod 与交付清单一致性，基线 LFS 开启态。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase6c-final-check.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("pods_svc_pvc", "kubectl get pods,svc,pvc -n gitea 2>&1"),
    ("sts_env", "kubectl get sts gitea -n gitea -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{\"\\n\"}{end}'"),
    ("images", "kubectl get sts gitea gitea-postgres -n gitea -o jsonpath='{range .items[*]}{.metadata.name}{\"\\t\"}{.spec.template.spec.containers[0].image}{\"\\n\"}{end}'"),
    ("batch_demo", "curl -s -o /dev/null -w 'lfs-demo batch=%{http_code}\\n' -u 'admin:f55803ea1fc9bbf5fbfb5e40912a85756709648d' -X POST http://192.168.66.10:30083/admin/lfs-demo.git/info/lfs/objects/batch -H 'Content-Type: application/vnd.git-lfs+json' -H 'Accept: application/vnd.git-lfs+json' -d '{\"operation\":\"upload\",\"transfers\":[\"basic\"],\"objects\":[{\"oid\":\"988c94d8fe425d6d34f04779e774c9da628ce7b8587afa37bb69bcb22789cc65\",\"size\":4096}]}'"),
    ("ini_line24", "kubectl exec -n gitea gitea-0 -- sh -c 'sed -n \"24p;26p\" /data/gitea/conf/app.ini'"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=120)
        print_result(label, r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
