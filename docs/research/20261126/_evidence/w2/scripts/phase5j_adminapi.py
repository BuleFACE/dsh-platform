# -*- coding: utf-8 -*-
"""补取证：admin/repos 端点真实状态码与响应体；version/config/swagger 权限对照。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5j-admin-api.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"

COMMANDS = [
    ("admin_repos_basic", f"curl -s -u 'admin:Admin@2026!' -o /tmp/ar.txt -w 'http=%{{http_code}}\\n' {BASE}/api/v1/admin/repos; echo '--- body ---'; head -c 300 /tmp/ar.txt; echo"),
    ("admin_repos_token", f"curl -s -H 'Authorization: token {TOKEN}' -o /tmp/ar2.txt -w 'http=%{{http_code}}\\n' {BASE}/api/v1/admin/repos; echo '--- body ---'; head -c 300 /tmp/ar2.txt; echo"),
    ("version_basic", f"curl -s -u 'admin:Admin@2026!' -o /tmp/ver.txt -w 'http=%{{http_code}}\\n' {BASE}/api/v1/version; head -c 300 /tmp/ver.txt; echo"),
    ("config_basic", f"curl -s -u 'admin:Admin@2026!' -o /tmp/cfg.txt -w 'http=%{{http_code}}\\n' {BASE}/api/v1/admin/config; head -c 300 /tmp/cfg.txt; echo"),
    ("user_repos_token", f"curl -s -H 'Authorization: token {TOKEN}' {BASE}/api/v1/user/repos | python3 -c \"import json,sys;d=json.load(sys.stdin);print([(r['full_name'],r['private'],r['empty'],r['size']) for r in d])\""),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
