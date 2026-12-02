# -*- coding: utf-8 -*-
"""
LFS 实验 A（全局默认状态，未注入任何 GITEA__lfs__*）：
1) 建宽 scope token；2) 裸 HTTP 打 LFS batch 接口（upload/download）；
3) 记录状态码、响应体、日志。不做真实 push，先看接口层表现。
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-a-batch.txt")
if os.path.exists(RAW):
    os.remove(RAW)

BASE = "http://192.168.66.10:30083"
ADMIN = "admin"
PWD = "Admin@2026!"
BATCH = f"{BASE}/admin/lfs-demo.git/info/lfs/objects/batch"

cli = connect()
try:
    # 宽 scope token
    body = json.dumps({"name": "probe-token-wide",
                       "scopes": ["read:user", "read:repository", "write:repository"]})
    cmd = (f"curl -s -u '{ADMIN}:{PWD}' -X POST {BASE}/api/v1/users/{ADMIN}/tokens "
           f"-H 'Content-Type: application/json' -d '{body}'")
    r = run(cli, cmd, timeout=60)
    print_result("create_wide_token", r, RAW)
    token = json.loads(r["stdout"])["sha1"]
    print_result("token_masked", {"command": "(提取宽 token)", "exit_code": 0,
                                  "stdout": f"token={token[:6]}...{token[-8:]} len={len(token)}",
                                  "stderr": "", "duration_s": 0}, RAW)

    # 构造一个真实小文件及其 sha256，供 batch 使用
    r = run(cli, "head -c 2048 /dev/urandom > /tmp/lfs-sample.bin && sha256sum /tmp/lfs-sample.bin && stat -c %s /tmp/lfs-sample.bin", timeout=30)
    print_result("make_sample", r, RAW)
    oid = r["stdout"].split()[0]
    size = r["stdout"].strip().splitlines()[-1]

    # batch upload
    batch_body = json.dumps({"operation": "upload", "transfers": ["basic"],
                             "objects": [{"oid": oid, "size": int(size)}]})
    cmd = (f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u '{ADMIN}:{token}' "
           f"-X POST '{BATCH}' "
           f"-H 'Content-Type: application/vnd.git-lfs+json' "
           f"-H 'Accept: application/vnd.git-lfs+json' "
           f"-d '{batch_body}'")
    r = run(cli, cmd, timeout=60)
    print_result("batch_upload_default", r, RAW)

    # batch download
    batch_body_d = json.dumps({"operation": "download", "transfers": ["basic"],
                               "objects": [{"oid": oid, "size": int(size)}]})
    cmd = (f"curl -s -w '\\nHTTP_CODE=%{{http_code}}\\n' -u '{ADMIN}:{token}' "
           f"-X POST '{BATCH}' "
           f"-H 'Content-Type: application/vnd.git-lfs+json' "
           f"-H 'Accept: application/vnd.git-lfs+json' "
           f"-d '{batch_body_d}'")
    r = run(cli, cmd, timeout=60)
    print_result("batch_download_default", r, RAW)

    # 探测后日志中 LFS 相关行
    r = run(cli, "kubectl logs -n gitea gitea-0 --tail=200 2>&1 | grep -i -E 'lfs|batch' || echo '(no lfs log lines)'", timeout=60)
    print_result("logs_after_batch", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
