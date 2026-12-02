# -*- coding: utf-8 -*-
"""深入核对：设置页表单字段、swagger 中 LFS 相关 API、二进制内模板字符串。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-c2-inspect.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"

cli = connect()
try:
    # 设置页所有 checkbox / input 名称
    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' {BASE}/admin/lfs-demo/settings -o /tmp/settings.html && grep -o -E 'name=\"[^\"]+\"' /tmp/settings.html | sort -u | head -n 60", timeout=60)
    print_result("settings_form_fields", r, RAW)

    # 设置页是否出现 LFS 字样（不区分大小写，整页）
    r = run(cli, "grep -c -i lfs /tmp/settings.html; grep -i -o -E '[^>]{0,30}LFS[^<]{0,30}' /tmp/settings.html | head -n 10", timeout=60)
    print_result("settings_lfs_count", r, RAW)

    # swagger 中 lfs 路径
    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' {BASE}/api/v1/swagger | grep -o -E '/[^\"]*lfs[^\"]*' | sort -u | head -n 20", timeout=60)
    print_result("swagger_lfs_paths", r, RAW)

    # 容器内二进制里检索 per-repo LFS 开关相关字符串（lfs_enabled / EnableLFS）
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'strings /usr/local/bin/gitea 2>/dev/null | grep -i -E \"lfs_enabled|EnableLFS|disable.lfs|repository.lfs\" | sort -u | head -n 30'", timeout=120)
    print_result("binary_lfs_strings", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
