# -*- coding: utf-8 -*-
"""LFS 实验 E：下载回环——全新 clone，校验 smudge 出的实体文件与源文件 sha256 一致。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase4-e-download.txt")
if os.path.exists(RAW):
    os.remove(RAW)

TOKEN = "f55803ea1fc9bbf5fbfb5e40912a85756709648d"
URL = f"http://admin:{TOKEN}@192.168.66.10:30083/admin/lfs-demo.git"

SETUP = f"""
set -e
rm -rf ~/lfs-demo-check
git clone {URL} ~/lfs-demo-check
cd ~/lfs-demo-check
git lfs install --local
echo '--- pointer 内容 ---'
cat sample.bin
echo '--- 实体校验 ---'
sha256sum sample.bin /tmp/lfs-sample.bin
git lfs ls-files
"""

cli = connect()
try:
    r = run(cli, SETUP, timeout=120)
    print_result("fresh_clone_smudge", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
