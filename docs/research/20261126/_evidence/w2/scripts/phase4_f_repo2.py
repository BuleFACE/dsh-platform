# -*- coding: utf-8 -*-
"""仓库层核查：建第二个仓库；枚举仓库 JSON 顶层键（找 lfs 字段）；batch 跟随全局。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-f-repo2.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"
TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"

cli = connect()
try:
    body = json.dumps({"name": "lfs-demo2", "private": True, "auto_init": False})
    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' -X POST {BASE}/api/v1/user/repos -H 'Content-Type: application/json' -d '{body}'", timeout=60)
    print_result("repo2_create", r, RAW)

    r = run(cli, f"curl -s -u '{ADMIN}:{PWD}' {BASE}/api/v1/repos/{ADMIN}/lfs-demo2 -o /tmp/repo2.json -w 'http=%{{http_code}}\\n' && python3 -c \"import json;d=json.load(open('/tmp/repo2.json'));print('TOP_KEYS=', sorted(d.keys()));print('LFS_KEYS=', [k for k in d if 'lfs' in k.lower()])\"", timeout=60)
    print_result("repo2_json_keys", r, RAW)

    # repo2 batch（全局 LFS 开启中）
    BATCH2 = f"{BASE}/admin/lfs-demo2.git/info/lfs/objects/batch"
    oid = "1f89bec29e40aa1cc28e0d59b355e5575d73bfe246edf38aad5fc9f7e801ca18"
    b = json.dumps({"operation": "upload", "transfers": ["basic"], "objects": [{"oid": oid, "size": 2048}]})
    r = run(cli, f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u '{ADMIN}:{TOKEN}' -X POST '{BATCH2}' -H 'Content-Type: application/vnd.git-lfs+json' -d '{b}'", timeout=60)
    print_result("repo2_batch_on", r, RAW)

    # 仓库设置页表单中是否存在 lfs 字段（会话 cookie 已在 phase4-c3 登录过，重新登一次保险）
    run(cli, f"curl -s -c /tmp/gitea.cookie -o /dev/null -d 'user_name={ADMIN}&password={PWD}' {BASE}/user/login", timeout=60)
    r = run(cli, f"curl -s -b /tmp/gitea.cookie {BASE}/admin/lfs-demo2/settings -o /tmp/s2.html && grep -o -E 'name=\"[^\"]*lfs[^\"]*\"' /tmp/s2.html; echo grep_rc=$?", timeout=60)
    print_result("repo2_settings_lfs_field", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
