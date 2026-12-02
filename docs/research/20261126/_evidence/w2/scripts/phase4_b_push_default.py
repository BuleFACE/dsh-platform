# -*- coding: utf-8 -*-
"""
LFS 实验 B（全局默认）：真实 git-lfs push（HTTPS + token），观察客户端表现、
远端对象落盘情况、容器内 LFS 目录与日志。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-b-push-default.txt")
if os.path.exists(RAW):
    os.remove(RAW)

TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"
BASE_URL = f"http://admin:{TOKEN}@192.168.66.10:30083/admin/lfs-demo.git"

SETUP = f"""
set -e
rm -rf ~/lfs-demo
git clone {BASE_URL} ~/lfs-demo
cd ~/lfs-demo
git config user.email admin@gitea.local
git config user.name admin
git lfs install --local
git lfs track "*.bin"
cp /tmp/lfs-sample.bin sample.bin
git add .gitattributes sample.bin
git commit -m "chore: lfs sample under global default"
"""

cli = connect()
try:
    r = run(cli, SETUP, timeout=120)
    print_result("clone_track_commit", r, RAW)

    r = run(cli, "cd ~/lfs-demo && GIT_TRACE=1 git push origin main 2>&1", timeout=120)
    print_result("git_push_default", r, RAW)

    r = run(cli, "cd ~/lfs-demo && git lfs ls-files 2>&1; echo ---; git log --oneline 2>&1", timeout=60)
    print_result("lfs_ls_files", r, RAW)

    r = run(cli, "kubectl exec -n gitea gitea-0 -- sh -c 'find /data/git/lfs /data/gitea/lfs -type f 2>&1 | head -n 30; echo ---; ls -laR /data/git/lfs 2>&1 | head -n 30'", timeout=60)
    print_result("remote_lfs_objects", r, RAW)

    r = run(cli, "kubectl logs -n gitea gitea-0 --tail=100 2>&1 | grep -i -E 'lfs|batch|push' | tail -n 30", timeout=60)
    print_result("logs_remote", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
