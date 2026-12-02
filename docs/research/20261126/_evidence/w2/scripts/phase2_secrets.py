# -*- coding: utf-8 -*-
"""生成 SECRET_KEY / INTERNAL_TOKEN（openssl rand），供 yaml Secret 使用。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

RAW = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..",
                   "_evidence", "w2", "raw", "phase2-secrets.txt")
if os.path.exists(RAW):
    os.remove(RAW)

cli = connect()
try:
    for label, cmd in [
        ("secret_key", "openssl rand -hex 32"),
        ("internal_token", "openssl rand -hex 32"),
    ]:
        r = run(cli, cmd, timeout=30)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
