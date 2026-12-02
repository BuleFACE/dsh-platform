# -*- coding: utf-8 -*-
"""会话登录后抓设置页；二进制直接 grep LFS 相关符号。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-c3-inspect.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"

cli = connect()
try:
    # 表单登录拿 session cookie
    r = run(cli, f"curl -s -c /tmp/gitea.cookie -o /dev/null -w 'login_http=%{{http_code}}\\n' -d 'user_name={ADMIN}&password={PWD}' {BASE}/user/login", timeout=60)
    print_result("session_login", r, RAW)

    r = run(cli, f"curl -s -b /tmp/gitea.cookie {BASE}/admin/lfs-demo/settings -o /tmp/settings.html && wc -c /tmp/settings.html && grep -c -i lfs /tmp/settings.html", timeout=60)
    print_result("settings_fetch", r, RAW)

    r = run(cli, "grep -o -E 'name=\"[^\"]+\"' /tmp/settings.html | sort -u | head -n 80", timeout=60)
    print_result("settings_fields", r, RAW)

    r = run(cli, "grep -i -o -E '.{20}LFS.{40}' /tmp/settings.html | head -n 20", timeout=60)
    print_result("settings_lfs_lines", r, RAW)

    # 二进制内符号（grep -a 当文本扫）
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -a -o -E \"lfs_enabled|LFSEnabled|EnableLFS|IsLFSDisabled|disable_lfs\" /usr/local/bin/gitea | sort -u | head'", timeout=120)
    print_result("binary_symbols", r, RAW)

    # swagger 可达性
    r = run(cli, f"curl -s -b /tmp/gitea.cookie -o /tmp/swagger.json -w 'swagger_http=%{{http_code}} size=%{{size_download}}\\n' {BASE}/api/v1/swagger && grep -o -E '/api/v1/repos/[^\"]*lfs[^\"]*' /tmp/swagger.json | sort -u | head", timeout=60)
    print_result("swagger", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
