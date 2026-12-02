# -*- coding: utf-8 -*-
"""sudo 复核 containerd 镜像清单与平台。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5i-images-sudo.txt")
if os.path.exists(RAW):
    os.remove(RAW)

cli = connect()
try:
    r = run(cli, "echo pp521 | sudo -S crictl images 2>&1 | grep -iE 'gitea|postgres'", timeout=60)
    print_result("crictl_sudo", r, RAW)
    r = run(cli, "echo pp521 | sudo -S k3s ctr images ls 2>&1 | grep -iE 'gitea|postgres'", timeout=60)
    print_result("ctr_sudo", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
