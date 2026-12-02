# -*- coding: utf-8 -*-
"""核查：repository 表是否有 per-repo LFS 字段；仓库设置页是否有 LFS 开关。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-c-inspect.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"

cli = connect()
try:
    r = run(cli, "kubectl exec -n gitea gitea-postgres-0 -- psql -U gitea -d gitea -c \"\\d repository\" 2>&1 | grep -i -E 'lfs|name|private|enabled'", timeout=60)
    print_result("repo_table_lfs_cols", r, RAW)

    r = run(cli, "kubectl exec -n gitea gitea-postgres-0 -- psql -U gitea -d gitea -c \"select column_name from information_schema.columns where table_name='repository' and column_name ilike '%lfs%';\" 2>&1", timeout=60)
    print_result("repo_lfs_columns", r, RAW)

    # 仓库设置页 HTML（basic auth），grep lfs
    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' {BASE}/admin/lfs-demo/settings | grep -i -o -E '.{{40}}lfs.{{60}}' | head -n 20", timeout=60)
    print_result("settings_html_lfs", r, RAW)

    # 全局管理配置页 LFS 相关
    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' {BASE}/admin/config | grep -i -o -E '.{{30}}lfs.{{50}}' | head -n 20", timeout=60)
    print_result("admin_config_lfs", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
