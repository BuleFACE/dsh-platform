# -*- coding: utf-8 -*-
"""远端落盘解析脚本，避免 zsh 引号问题；复核 vct/env/镜像引用。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5g-live-diff3.txt")
if os.path.exists(RAW):
    os.remove(RAW)

PARSE = r'''
import json, subprocess
for name in ("gitea", "gitea-postgres"):
    out = subprocess.check_output(["kubectl", "get", "sts", name, "-n", "gitea", "-o", "json"])
    d = json.loads(out)
    c = d["spec"]["template"]["spec"]["containers"][0]
    print("===", name)
    print("image=", c["image"])
    print("mounts=", [m["name"] for m in c["volumeMounts"]])
    print("vct=", [v["metadata"]["name"] for v in d["spec"]["volumeClaimTemplates"]])
    for e in c["env"]:
        val = e.get("value") or ("secret:" + e.get("valueFrom", {}).get("secretKeyRef", {}).get("key", "?"))
        print("  env", e["name"], "=", val)
'''

cli = connect()
try:
    sftp = cli.open_sftp()
    with sftp.open("/tmp/parse_sts.py", "w") as f:
        f.write(PARSE)
    sftp.close()
    r = run(cli, "python3 /tmp/parse_sts.py", timeout=60)
    print_result("sts_parse", r, RAW)

    r = run(cli, "k3s ctr images ls 2>&1 | grep -iE 'gitea|postgres' ; echo ---; k3s ctr -n k8s.io images ls 2>&1 | grep -iE 'gitea|postgres'", timeout=60)
    print_result("ctr_images2", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
