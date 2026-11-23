#!/usr/bin/env python3
"""在测试 VM 上构建引擎镜像 v1 并推送到本地 registry。

流程：本地编译 engine-bridge dist -> 上传构建上下文（产物 + 清单 + patch + Dockerfile）
      -> VM 上 docker build -> inspect 记录 ID/大小/架构 -> push 到本地 registry。

用法（本机 Python 经 paramiko 执行，不在本机跑 docker）：
    python scripts/engine/build_image.py              # 编译 -> 上传 -> 构建 -> push
    python scripts/engine/build_image.py build-only  # 不 push
    SKIP_LOCAL_BUILD=1                                 # 跳过本地编译（复用已有 dist）

环境变量（均有默认值，见 engine_lib.DEFAULTS）：
    IMAGE_TAG / DSH_BASE_IMAGE / NODE_IMAGE / NPM_REGISTRY / REGISTRY ...
"""
from __future__ import annotations

import subprocess
import sys
import time

from engine_lib import REPO_ROOT, cfg, connect, df_root_avail_gb, image_tag, run, upload_context, write_evidence


def local_build() -> None:
    print("[local] 编译 engine-bridge dist ...")
    proc = subprocess.run(
        ["pnpm", "--filter", "@dsh/engine-bridge", "build"],
        cwd=REPO_ROOT,
        shell=True,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        print(proc.stdout)
        print(proc.stderr)
        raise SystemExit("本地编译失败")
    print("[local] dist 编译完成")


def main() -> int:
    c = cfg()
    push = "build-only" not in sys.argv

    if not __import__("os").environ.get("SKIP_LOCAL_BUILD"):
        local_build()

    client = connect(c)
    try:
        avail_before = df_root_avail_gb(client)
        print(f"[disk] 构建前根分区可用 {avail_before:.2f} GB")
        if avail_before < float(c["MIN_DISK_GB"]):
            print(f"[disk] 可用低于 {c['MIN_DISK_GB']} GB，停止构建")
            return 2

        uploaded = upload_context(client, c)
        print(f"[context] 上传 {len(uploaded)} 项到 {c['REMOTE_CONTEXT']}")
        for item in uploaded:
            print(f"  - {item}")

        tag = image_tag(c)
        build_cmd = (
            f"cd {c['REMOTE_CONTEXT']} && DOCKER_BUILDKIT=1 docker build "
            f"--platform linux/amd64 "
            f"--build-arg DSH_BASE_IMAGE={c['DSH_BASE_IMAGE']} "
            f"--build-arg NODE_IMAGE={c['NODE_IMAGE']} "
            f"--build-arg NPM_REGISTRY={c['NPM_REGISTRY']} "
            f"-f deploy/engine/Dockerfile -t {tag} ."
        )
        t0 = time.time()
        rc, out, err = run(client, build_cmd, timeout=600)
        build_log = f"$ {build_cmd}\n\n[stdout]\n{out}\n\n[stderr]\n{err}\n"
        write_evidence("build.log", build_log)
        if rc != 0:
            print(f"[build] 失败 rc={rc}，证据: _probe/phase1/engine/build.log")
            return 1
        print(f"[build] 完成，耗时 {time.time() - t0:.1f}s")

        rc, inspect, _ = run(
            client,
            f"docker image inspect -f '{{{{.Id}}}} size={{{{.Size}}}} arch={{{{.Architecture}}}} os={{{{.Os}}}}' {tag}",
            timeout=60,
        )
        avail_after = df_root_avail_gb(client)
        print(f"[disk] 构建后根分区可用 {avail_after:.2f} GB")

        if push:
            rc, pout, perr = run(client, f"docker push {tag}", timeout=600)
            if rc != 0:
                print("[push] 失败 rc={rc}")
                write_evidence("push.log", f"{pout}\n{perr}")
                return 1
            print(f"[push] 已推送 {tag}")

        summary = (
            f"image={tag}\n"
            f"inspect={inspect.strip()}\n"
            f"disk_before_gb={avail_before:.2f}\n"
            f"disk_after_gb={avail_after:.2f}\n"
            f"push={'yes' if push else 'no'}\n"
        )
        write_evidence("image-info.txt", summary)
        print("\n[summary]\n" + summary)
        return 0
    finally:
        client.close()


if __name__ == "__main__":
    sys.exit(main())
