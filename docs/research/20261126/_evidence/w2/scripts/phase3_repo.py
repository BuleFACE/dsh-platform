# -*- coding: utf-8 -*-
"""阶段3收尾：token 鉴权核验；建探测仓库；导出仓库 JSON；查看 LFS 目录现状。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase3-repo.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"
TOKEN = "c0bf8ed66994c54c547404802539e8cd4562bbe2"

cli = connect()
try:
    r = run(cli, f"curl -s -H 'Authorization: token {TOKEN}' {BASE}/api/v1/user", timeout=60)
    print_result("token_whoami", r, RAW)

    # 建仓库 lfs-demo（私有，继承 DEFAULT_PRIVATE=private）
    body = json.dumps({"name": "lfs-demo", "private": True, "auto_init": False})
    cmd = (f"curl -s -u '{ADMIN}:{PWD}' -X POST {BASE}/api/v1/user/repos "
           f"-H 'Content-Type: application/json' -d '{body}'")
    r = run(cli, cmd, timeout=60)
    print_result("repo_create", r, RAW)

    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' {BASE}/api/v1/repos/{ADMIN}/lfs-demo", timeout=60)
    print_result("repo_json", r, RAW)

    # 容器内 LFS 相关目录现状
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'ls -la /data/git/lfs 2>&1; echo ---; ls -laR /data/gitea/lfs 2>&1 | head -n 20; echo ---; find /data -maxdepth 4 -type d -name lfs 2>&1'", timeout=60)
    print_result("lfs_dirs", r, RAW)

    # 配置中 LFS 相关行
    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'grep -n -i lfs /data/gitea/conf/app.ini'", timeout=60)
    print_result("appini_lfs", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
