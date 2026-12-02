# -*- coding: utf-8 -*-
"""阶段1：只读探测 VM 当前状态，原始输出落证据 raw 目录。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _ssh import connect, run, print_result

RAW = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..",
                   "_evidence", "w2", "raw", "phase1-probe.txt")
os.makedirs(os.path.dirname(RAW), exist_ok=True)
if os.path.exists(RAW):
    os.remove(RAW)

COMMANDS = [
    ("identity", "id; echo '---'; uname -a; echo '---'; cat /etc/os-release; echo '---'; free -h; echo '---'; df -h /"),
    ("tools", "command -v kubectl; command -v docker; command -v k3s; command -v git; git --version 2>&1; echo '---'; ls -l /etc/rancher/k3s/k3s.yaml 2>&1"),
    ("apt_git_lfs", "apt-cache policy git-lfs 2>&1"),
    ("ss_listen", "ss -ltn 2>&1"),
    ("k8s_namespaces", "kubectl get ns 2>&1"),
    ("k8s_svc_all", "kubectl get svc -A 2>&1"),
    ("k8s_pvc_all", "kubectl get pvc -A 2>&1"),
    ("k8s_sc", "kubectl get sc 2>&1"),
    ("k8s_nodes", "kubectl get nodes -o wide 2>&1"),
    ("k8s_pods_all", "kubectl get pods -A 2>&1"),
    ("docker_images", "docker images 2>&1"),
    ("containerd_images", "echo pp521 | sudo -S k3s ctr images ls 2>&1 | head -n 80"),
    ("home_dir", "ls -la ~ 2>&1; echo '---'; ls -la ~/gitea-deploy 2>&1"),
    ("registries_yaml", "cat /etc/rancher/k3s/registries.yaml 2>&1"),
]

cli = connect()
try:
    for label, cmd in COMMANDS:
        r = run(cli, cmd, timeout=60)
        print_result(label, r, raw_file=RAW)
finally:
    cli.close()
print("DONE ->", os.path.normpath(RAW))
