# -*- coding: utf-8 -*-
"""阶段2前置：核查本地 docker 镜像架构、候选 NodePort 空闲、k3s 版本与磁盘。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

RAW = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..",
                   "_evidence", "w2", "raw", "phase2-check.txt")
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("k3s_version", "k3s --version 2>&1; echo '---'; kubectl version 2>&1 | head -n 5"),
    ("gitea_docker_arch", "docker inspect gitea/gitea:28.4.0 --format 'Arch={{.Architecture}} Os={{.Os}} Id={{.Id}} Digest={{index .RepoDigests 0}}' 2>&1"),
    ("pg_docker_arch", "docker inspect docker.m.daocloud.io/library/postgres:16-alpine --format 'Arch={{.Architecture}} Os={{.Os}} Id={{.Id}}' 2>&1"),
    ("port_30083_host", "ss -ltn | grep -E '3008[0-9]' 2>&1; echo rc=$?"),
    ("port_30083_k8s", "kubectl get svc -A -o wide 2>&1 | grep -E '30083|30084|30085' ; echo rc=$?"),
    ("disk_mem", "df -h /; echo '---'; free -h; echo '---'; docker system df 2>&1 | head -n 10"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
