# -*- coding: utf-8 -*-
"""把 check-gitea.sh 传到 VM 实跑一遍，校验脚本本身无语法/逻辑错误。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5k-check-script.txt")
if os.path.exists(RAW):
    os.remove(RAW)

cli = connect()
try:
    sftp = cli.open_sftp()
    sftp.put(os.path.join(HERE, "check-gitea.sh"), "/home/raticat/gitea-deploy/check-gitea.sh")
    sftp.close()
    env = ("NS=gitea NODE_IP=192.168.66.10 NODE_PORT=30083 "
           "ADMIN_USER=admin ADMIN_PASS='Admin@2026!' "
           "GITEA_TOKEN=f55803ea1fc9bbf5fbfb5e40912a85756709648d "
           "EXPECT_ARCH=x86_64")
    r = run(cli, f"bash -n /home/raticat/gitea-deploy/check-gitea.sh && {env} bash /home/raticat/gitea-deploy/check-gitea.sh", timeout=180)
    print_result("check_script_run", r, RAW)
    print("exit_code=", r["exit_code"])
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
