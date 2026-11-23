#!/usr/bin/env python3
"""
Phase1 暖池调度器部署脚本（测试 VM 192.168.66.10，k3s）。

流程：
  1. 上传构建上下文（本地编译的 dist + prod 依赖清单 + 部署清单）到 VM；
  2. VM 上构建占位镜像与调度器镜像，push 本地 harbor，导入 k3s containerd；
  3. apply dsh-scheduler / dsh-engine 命名空间、RBAC、ConfigMap/Secret/PVC、Deployment；
  4. 等待调度器 Pod 就绪、暖池 8 实例就绪，留存取证。

只读边界：既有 dsh 命名空间资源不改动；本脚本只创建 dsh-scheduler / dsh-engine 内新资源。
"""
from __future__ import annotations

import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
from warmpool_scheduler_lib import connect, run, k3s, upload, save_evidence  # noqa: E402

REMOTE_ROOT = "/home/raticat/scheduler-build"
PLACEHOLDER_IMG = "192.168.66.10:30002/myapps/warmpool-placeholder:phase1-v1"
SCHED_IMG = "192.168.66.10:30002/myapps/dsh-scheduler:phase1-v1"
NODE_IMAGE = "docker.m.daocloud.io/library/node:22-alpine"

MANIFESTS = [
    "00-namespace.yaml",
    "01-rbac.yaml",
    "02-config.yaml",
    "03-secret.yaml",
    "04-data-pvc.yaml",
    "05-scheduler.yaml",
]

# 本地 → 远程相对路径（文件）
UPLOAD_FILES = [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "packages/scheduler/package.json",
    "config/base.yaml",
    "config/test.yaml",
    "deploy/scheduler/Dockerfile",
    "deploy/scheduler/placeholder/Dockerfile",
    "deploy/scheduler/placeholder/default.conf",
]

EVID_DIR = os.path.join(REPO, "_probe", "phase1", "scheduler")
LOG_LINES: list[str] = []


def log(msg: str) -> None:
    print(msg)
    LOG_LINES.append(msg)


def sh(c, cmd: str, timeout: int = 300, check: bool = True) -> tuple[int, str, str]:
    rc, out, err = run(c, cmd, timeout=timeout)
    LogLine = f"$ {cmd}\n{out.rstrip()}"
    if err.strip():
        LogLine += f"\n[stderr] {err.strip()}"
    log(LogLine)
    if check and rc != 0:
        raise RuntimeError(f"命令失败 rc={rc}: {cmd}\n{err}")
    return rc, out, err


def upload_tree(c, sftp, local_root: str, remote_root: str) -> None:
    for dirpath, _dirs, files in os.walk(local_root):
        rel = os.path.relpath(dirpath, local_root)
        remote_dir = remote_root if rel == "." else f"{remote_root}/{rel.replace(os.sep, '/')}"
        run(c, f"mkdir -p {remote_dir}")
        for f in files:
            local = os.path.join(dirpath, f)
            remote = f"{remote_dir}/{f}"
            sftp.put(local, remote)


def main() -> int:
    c = connect()
    sftp = c.open_sftp()

    log("=== 0. 磁盘基线 ===")
    sh(c, "df -h /")

    # 上传上下文
    log("=== 1. 上传构建上下文 ===")
    sh(c, f"mkdir -p {REMOTE_ROOT}/packages/scheduler {REMOTE_ROOT}/config {REMOTE_ROOT}/deploy/scheduler/placeholder {REMOTE_ROOT}/manifest")
    for rel in UPLOAD_FILES:
        local = os.path.join(REPO, rel)
        remote = f"{REMOTE_ROOT}/{rel}"
        remote_dir = os.path.dirname(remote)
        run(c, f"mkdir -p {remote_dir}")
        sftp.put(local, remote)
        log(f"uploaded {rel}")

    # dist 整树上传
    upload_tree(
        c,
        sftp,
        os.path.join(REPO, "packages", "scheduler", "dist"),
        f"{REMOTE_ROOT}/packages/scheduler/dist",
    )
    for mf in MANIFESTS:
        sftp.put(os.path.join(REPO, "deploy", "scheduler", mf), f"{REMOTE_ROOT}/manifest/{mf}")

    # 构建占位镜像
    log("=== 2. 构建占位镜像（nginx + /healthz） ===")
    sh(
        c,
        f"docker build -t {PLACEHOLDER_IMG} -f {REMOTE_ROOT}/deploy/scheduler/placeholder/Dockerfile "
        f"{REMOTE_ROOT}/deploy/scheduler/placeholder",
        timeout=300,
    )

    # 构建调度器镜像
    log("=== 3. 构建调度器镜像 ===")
    sh(
        c,
        f"docker build -t {SCHED_IMG} -f {REMOTE_ROOT}/deploy/scheduler/Dockerfile "
        f"--build-arg NODE_IMAGE={NODE_IMAGE} {REMOTE_ROOT}",
        timeout=300,
    )

    # 说明：测试 VM Harbor（harbor/harbor:30002）当前未就绪（Pod 被 ephemeral-storage
    # 驱逐、ImagePullBackOff、nginx 502、Endpoints 为空），属既有平台故障，本任务不修复。
    # 沿用 Phase0 已验证的直导路径：docker save → k3s ctr images import 入 containerd。
    # 置环境变量 SKIP_HARBOR_PUSH=0 可在 Harbor 恢复后补推仓库。
    skip_push = os.environ.get("SKIP_HARBOR_PUSH", "1") != "0"
    log("=== 4. 导入 k3s containerd" + ("（跳过 harbor push，仓库故障）" if skip_push else "（含 harbor push）") + " ===")
    for idx, img in enumerate((PLACEHOLDER_IMG, SCHED_IMG)):
        if not skip_push:
            sh(c, f"docker push {img}", timeout=300)
        tar = f"/tmp/sched-img-{idx}.tar"
        sh(c, f"docker save -o {tar} {img}", timeout=300)
        sh(c, f"sudo -A k3s ctr images import {tar}", timeout=300)
        sh(c, f"rm -f {tar}")

    log("=== 5. 应用部署清单 ===")
    for mf in MANIFESTS:
        sh(c, f"sudo -A k3s kubectl apply -f {REMOTE_ROOT}/manifest/{mf}")
    # ConfigMap/Secret 变更不会自动滚动 Pod，显式 restart 使新环境变量生效
    sh(c, "sudo -A k3s kubectl rollout restart deployment/scheduler -n dsh-scheduler")

    log("=== 6. 等待调度器就绪（readyReplicas=1） ===")
    deadline = time.time() + 120
    ready = False
    while time.time() < deadline:
        rc, out, _ = k3s(c, "get", "deploy", "scheduler", "-n", "dsh-scheduler", "-o", "jsonpath={.status.readyReplicas}")
        if out.strip() == "1":
            ready = True
            break
        time.sleep(5)
    log(f"scheduler ready={ready}")

    rc, out, _ = k3s(c, "get", "all", "-n", "dsh-scheduler")
    log(out)
    rc, out, _ = k3s(c, "logs", "-n", "dsh-scheduler", "deploy/scheduler", "--tail=50")
    log(out)

    log("=== 7. 等待暖池 8 实例就绪 ===")
    deadline = time.time() + 180
    pool_ready = False
    while time.time() < deadline:
        rc, out, _ = k3s(c, "get", "deploy", "warmpool", "-n", "dsh-engine", "-o", "jsonpath={.status.readyReplicas}")
        if out.strip() == "8":
            pool_ready = True
            break
        time.sleep(5)
    log(f"warmpool ready=8: {pool_ready}")

    rc, out, _ = k3s(c, "get", "pods", "-n", "dsh-engine", "-o", "wide")
    log(out)
    rc, out, _ = k3s(c, "get", "svc", "-n", "dsh-engine")
    log(out)
    rc, out, _ = k3s(c, "get", "deploy", "-n", "dsh-engine")
    log(out)

    sh(c, "df -h /")
    sftp.close()
    c.close()

    os.makedirs(EVID_DIR, exist_ok=True)
    save_evidence(os.path.join(EVID_DIR, "03-deploy.txt"), "Phase1 scheduler deploy", LOG_LINES)
    log(f"\n[evidence] {os.path.join(EVID_DIR, '03-deploy.txt')}")
    return 0 if ready and pool_ready else 1


if __name__ == "__main__":
    sys.exit(main())
