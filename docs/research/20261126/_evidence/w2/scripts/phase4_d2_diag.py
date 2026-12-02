# -*- coding: utf-8 -*-
"""诊断：env 是否进容器；admin/config 暴露的 LFS 配置；二进制内 LFS 配置键名。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-d2-diag.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"

cli = connect()
try:
    r = run(cli, "kubectl exec -n gitea gitea-0 -- env | grep -i lfs", timeout=60)
    print_result("container_env_lfs", r, RAW)

    r = run(cli, f"curl -s -H 'Authorization: token {TOKEN}' {BASE}/api/v1/admin/config -o /tmp/admincfg.json -w 'http=%{{http_code}}\\n' && python3 -c \"import json;d=json.load(open('/tmp/admincfg.json'));print(json.dumps(d.get('lfs', d), ensure_ascii=False, indent=2)[:1500])\"", timeout=60)
    print_result("admin_config_lfs", r, RAW)

    # 二进制内配置键名线索
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -a -o -E \"LFS_START_SERVER|LFS_JWT_SECRET|lfs\\.ENABLED|JWTSecret\" /usr/local/bin/gitea | sort -u'", timeout=120)
    print_result("binary_keys", r, RAW)

    # app.ini 全文 LFS 相关
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -i -E \"lfs|jwt\" /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_all_lfs", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
