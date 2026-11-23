#!/usr/bin/env python3
"""引擎镜像 v1 构建/部署/验证共用的 VM 连接与上下文上传工具。

所有地址、标签、命名空间均来自环境变量（带 Phase1 测试 VM 默认值），脚本内不写死凭据；
DOUBAO_API_KEY 只在部署时从既有 dsh Pod 临时读取并经 stdin 注入，不落盘到仓库或 VM 文件。

sudo 提权沿用 Phase0 验证过的 SUDO_ASKPASS + sudo -A 方式（`echo pw | sudo -S` 包装器在
部分场景会导致 kubectl 实际未执行，见 Phase0 报告 §5.1）。
"""
from __future__ import annotations

import os
import posixpath
from pathlib import Path
from typing import Any

import paramiko

REPO_ROOT = Path(__file__).resolve().parents[2]

DEFAULTS: dict[str, str] = {
    "VM_HOST": "192.168.66.10",
    "VM_USER": "raticat",
    "REGISTRY": "192.168.66.10:30002",
    "REGISTRY_REPO": "myapps",
    "IMAGE_NAME": "dsh-engine",
    "IMAGE_TAG": "phase1-v1",
    "DSH_BASE_IMAGE": "192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3",
    "NODE_IMAGE": "node:24-alpine",
    "NPM_REGISTRY": "https://registry.npmmirror.com",
    "NAMESPACE": "dsh-engine",
    "DEPLOY_NAME": "dsh-engine-test",
    "PVC_NAME": "dsh-engine-data",
    "SERVICE_NAME": "dsh-engine-test",
    "BRIDGE_PORT": "8100",
    "REMOTE_CONTEXT": "/home/raticat/dsh-engine/context",
    "MIN_DISK_GB": "1",
}

ASKPASS_SETUP = "printf '#!/bin/sh\\necho %s\\n' > $HOME/askpass.sh && chmod +x $HOME/askpass.sh"


def cfg() -> dict[str, str]:
    out = {k: os.environ.get(k, v) for k, v in DEFAULTS.items()}
    pwd = os.environ.get("VM_PWD")
    if not pwd:
        raise SystemExit("缺少 VM_PWD：请通过环境变量提供测试 VM 口令（仓库内不保存凭据）")
    out["VM_PWD"] = pwd
    return out


def image_tag(c: dict[str, str]) -> str:
    return f"{c['REGISTRY']}/{c['REGISTRY_REPO']}/{c['IMAGE_NAME']}:{c['IMAGE_TAG']}"


def connect(c: dict[str, str]) -> paramiko.SSHClient:
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(c["VM_HOST"], 22, c["VM_USER"], c["VM_PWD"], timeout=20)
    stdin, stdout, _ = client.exec_command(ASKPASS_SETUP % c["VM_PWD"], timeout=15)
    stdout.channel.recv_exit_status()
    return client


def run(
    client: paramiko.SSHClient,
    cmd: str,
    timeout: int = 300,
    quiet: bool = False,
) -> tuple[int, str, str]:
    """执行远程命令，返回 (rc, stdout, stderr)。sudo 命令自动走 askpass。"""
    if cmd.startswith("sudo "):
        cmd = f"export SUDO_ASKPASS=$HOME/askpass.sh; {cmd}"
    if not quiet:
        print(f"$ {cmd}")
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    rc = stdout.channel.recv_exit_status()
    if not quiet:
        if out.strip():
            print(out.rstrip())
        if err.strip():
            print("[stderr]", err.rstrip()[:2000])
    return rc, out, err


def kubectl(args: str, c: dict[str, str]) -> str:
    return f"sudo -A k3s kubectl {args}"


def df_root_avail_gb(client: paramiko.SSHClient) -> float:
    _, out, _ = run(client, "df -P / | awk 'NR==2 {print $4}'", quiet=True)
    return int(out.strip()) / 1024 / 1024


def _ensure_remote_dir(sftp: paramiko.SFTPClient, remote_dir: str) -> None:
    parts = remote_dir.strip("/").split("/")
    cur = ""
    for part in parts:
        cur = f"{cur}/{part}"
        try:
            sftp.stat(cur)
        except FileNotFoundError:
            sftp.mkdir(cur)


def upload_file(sftp: paramiko.SFTPClient, local: Path, remote: str) -> None:
    _ensure_remote_dir(sftp, posixpath.dirname(remote))
    sftp.put(str(local), remote)


def upload_tree(sftp: paramiko.SFTPClient, local_dir: Path, remote_dir: str) -> int:
    """整树上传目录，返回文件数。"""
    count = 0
    for local in local_dir.rglob("*"):
        if local.is_file():
            rel = local.relative_to(local_dir).as_posix()
            upload_file(sftp, local, f"{remote_dir}/{rel}")
            count += 1
    return count


def upload_context(client: paramiko.SSHClient, c: dict[str, str]) -> list[str]:
    """上传构建上下文：桥编译产物 dist + 清单 + patch + Dockerfile（不含 .dockerignore）。"""
    sftp = client.open_sftp()
    remote_root = c["REMOTE_CONTEXT"]
    uploaded: list[str] = []

    rel_files = [
        "package.json",
        "deploy/engine/patch.yml",
        "deploy/engine/Dockerfile",
        "packages/engine-bridge/package.json",
    ]
    try:
        for rel in rel_files:
            local = REPO_ROOT / rel
            if not local.exists():
                raise FileNotFoundError(f"上下文文件缺失: {rel}")
            upload_file(sftp, local, f"{remote_root}/{rel}")
            uploaded.append(rel)

        dist_dir = REPO_ROOT / "packages" / "engine-bridge" / "dist"
        if not dist_dir.exists():
            raise FileNotFoundError("engine-bridge/dist 不存在，请先本地 pnpm --filter @dsh/engine-bridge build")
        n = upload_tree(sftp, dist_dir, f"{remote_root}/packages/engine-bridge/dist")
        uploaded.append(f"packages/engine-bridge/dist/ ({n} files)")
    finally:
        sftp.close()
    return uploaded


def write_evidence(name: str, content: str) -> Path:
    """把本地证据落盘到 _probe/phase1/engine/。"""
    ev_dir = REPO_ROOT / "_probe" / "phase1" / "engine"
    ev_dir.mkdir(parents=True, exist_ok=True)
    path = ev_dir / name
    path.write_text(content, encoding="utf-8")
    return path
