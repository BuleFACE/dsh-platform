# -*- coding: utf-8 -*-
"""阶段2镜像：docker save gitea:28.4.0(amd64, digest 已核对) + postgres:16-alpine，
导入 k3s containerd（与 docker 缓存互相独立）。全程只在 ~/gitea-deploy/ 内写文件。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

RAW = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..",
                   "_evidence", "w2", "raw", "phase2-images.txt")
if os.path.exists(RAW):
    os.remove(RAW)

STEPS = [
    ("mkdir_and_retag", "mkdir -p ~/gitea-deploy && docker tag docker.m.daocloud.io/library/postgres:16-alpine postgres:16-alpine && docker images | grep -E 'gitea/gitea|postgres.*16-alpine'"),
    ("docker_save", "docker save gitea/gitea:28.4.0 postgres:16-alpine -o ~/gitea-deploy/images.tar && ls -lh ~/gitea-deploy/images.tar"),
    ("ctr_import", "echo pp521 | sudo -S k3s ctr images import ~/gitea-deploy/images.tar 2>&1"),
    ("ctr_verify", "echo pp521 | sudo -S k3s ctr images ls 2>&1 | grep -E 'gitea|postgres:16-alpine'"),
]

cli = connect()
try:
    for label, cmd in STEPS:
        timeout = 300 if label == "docker_save" else 180
        r = run(cli, cmd, timeout=timeout)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
