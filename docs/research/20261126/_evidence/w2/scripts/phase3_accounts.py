# -*- coding: utf-8 -*-
"""阶段3：gitea admin user create；API 生成 access token；核验身份与权限。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase3-accounts.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"

cli = connect()
try:
    # 1. 创建管理员（容器内 gitea CLI）
    cmd = (f"kubectl exec -n gitea gitea-0 -- su-exec git /usr/local/bin/gitea admin user create "
           f"--username {ADMIN} --password '{PWD}' "
           f"--email admin@gitea.local --admin --must-change-password=false 2>&1")
    r = run(cli, cmd, timeout=60)
    print_result("admin_create", r, RAW)

    # 2. basic auth 核验：当前用户
    cmd = f"curl -s -u '{ADMIN}:{PWD}' {BASE}/api/v1/user"
    r = run(cli, cmd, timeout=60)
    print_result("api_whoami_basic", r, RAW)

    # 3. 生成 access token（scope: 仓库读写）
    body = json.dumps({"name": "lfs-probe-token",
                       "scopes": ["write:repository", "read:repository"]})
    cmd = (f"curl -s -u '{ADMIN}:{PWD}' -X POST {BASE}/api/v1/users/{ADMIN}/tokens "
           f"-H 'Content-Type: application/json' -d '{body}'")
    r = run(cli, cmd, timeout=60)
    print_result("api_create_token", r, RAW)

    # 4. 列出 token（不回显明文，只看 name/scopes）
    cmd = f"curl -s -u '{ADMIN}:{PWD}' {BASE}/api/v1/users/{ADMIN}/tokens"
    r = run(cli, cmd, timeout=60)
    print_result("api_list_tokens", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
