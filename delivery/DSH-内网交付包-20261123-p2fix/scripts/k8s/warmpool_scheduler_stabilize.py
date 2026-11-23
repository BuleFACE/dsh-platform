#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
阻塞期稳定化（仅作用于本线 dsh-scheduler 命名空间）：
1. 缩容 scheduler Deployment 到 0，停止驱逐-重建循环；
2. 删除本线 Evicted/Unknown 残留 Pod；
3. 留存阻塞证据（节点压力、Pod 现状、磁盘）。
环境恢复后直接重跑 warmpool_scheduler_deploy.py 即可重新拉起，无需手工改清单。
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from warmpool_scheduler_lib import connect, run, k3s, save_evidence  # noqa: E402

EVID = os.path.join(HERE, "..", "..", "_probe", "phase1", "scheduler", "20-stabilize.txt")
NS = "dsh-scheduler"
lines: list[str] = []


def record(title, rc, out, err):
    lines.append(f"### {title} (rc={rc})\n{out.rstrip()}")
    if err.strip():
        lines.append(f"[stderr] {err.strip()}")
    lines.append("")
    print(f"--- {title}\n{out.rstrip()}")


c = connect()
record("df before", *run(c, "df -h /"))
record("node taints/condition", *k3s(c, "describe", "node", "raticat"))
record("pods before", *k3s(c, "get", "pods", "-n", NS, "-o", "wide"))

record("scale deployment to 0", *k3s(c, "scale", "deployment/scheduler", "-n", NS, "--replicas=0"))
record("delete evicted residue", *k3s(c, "delete", "pods", "-n", NS,
       "--field-selector", "status.phase=Failed", "--ignore-not-found=true"))

record("pods after", *k3s(c, "get", "pods", "-n", NS, "-o", "wide"))
record("deployment after", *k3s(c, "get", "deploy", "-n", NS))
record("svc", *k3s(c, "get", "svc", "-n", NS))
record("rbac", *k3s(c, "get", "sa,role,rolebinding,configmap,secret,pvc", "-n", NS))
record("dsh-engine ns (只读对照)", *k3s(c, "get", "all", "-n", "dsh-engine"))
record("df after", *run(c, "df -h /"))
c.close()
save_evidence(EVID, "Stabilize scheduler namespace", lines)
print(f"[evidence] {EVID}")
