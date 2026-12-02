# -*- coding: utf-8 -*-
"""复核 containerd/crictl 镜像清单与架构。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "..", "_evidence", "w2", "raw", "phase5h-images.txt")
if os.path.exists(RAW):
    os.remove(RAW)

cli = connect()
try:
    r = run(cli, "crictl images 2>&1 | grep -iE 'gitea|postgres'", timeout=60)
    print_result("crictl_images", r, RAW)
    r = run(cli, "k3s ctr images ls 2>&1 | head -30", timeout=60)
    print_result("ctr_all_head", r, RAW)
    r = run(cli, "kubectl get pods -n gitea -o jsonpath='{range .items[*]}{.metadata.name}{\"\\t\"}{.status.containerStatuses[0].image}{\"\\t\"}{.status.containerStatuses[0].imageID}{\"\\n\"}{end}'", timeout=60)
    print_result("pod_image_id", r, RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
