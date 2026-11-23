#!/usr/bin/env python3
"""创建/核验引擎凭据 Secret（命名空间 dsh-engine）。

Secret：`dsh-engine-secret`，key `doubaoApiKey`，注入为 Pod 环境变量 `DOUBAO_API_KEY`。

凭据路径（与 deploy.py 历史一致，只读复用既有 dsh ns Pod）：
  从既有 dsh Pod `/root/.dsh/.credentials.yaml` 正则抽取 DOUBAO_API_KEY，
  经 SSH stdin 写入 `kubectl apply -f -`；不落仓库、不落 VM 文件、不进日志/证据，
  证据清单中 key 一律替换为 `<REDACTED>`，核验只打印变量名与长度。

子命令：
    create   抽取 key -> 渲染 Secret 清单 -> stdin apply -> 落脱敏证据
    verify   核验 Secret 存在且 key 非空；核验我方 Pod 内 DOUBAO_API_KEY 存在（仅长度）

注意：envFrom/secretKeyRef 在 Pod 创建时解析，Secret 创建后已存在的 Pod 不会自动拿到；
需重建 Pod（测试 Deployment 删 Pod 由 ReplicaSet 重建；暖池由调度线滚动重建）。
"""
from __future__ import annotations

import json
import sys

from engine_lib import cfg, connect, kubectl, run, write_evidence
from deploy import find_dsh_pod, extract_key

SECRET_NAME = "dsh-engine-secret"
SECRET_KEY = "doubaoApiKey"
ENV_VAR = "DOUBAO_API_KEY"

SECRET_TEMPLATE = """apiVersion: v1
kind: Secret
metadata:
  name: {secret}
  namespace: {namespace}
type: Opaque
stringData:
  {key}: "{value}"
"""


def create(client, c) -> None:
    pod = find_dsh_pod(client, c)
    print(f"[secret] 复用既有 dsh Pod（只读取 key）: {pod}")
    key = extract_key(client, c, pod)
    print(f"[secret] 已读取 {ENV_VAR}（len={len(key)}，不落盘/不打印）")

    manifest = SECRET_TEMPLATE.format(
        secret=SECRET_NAME, namespace=c["NAMESPACE"], key=SECRET_KEY, value=key,
    )
    write_evidence("secret-manifest.redacted.yaml", manifest.replace(key, "<REDACTED>"))

    apply_cmd = f"export SUDO_ASKPASS=$HOME/askpass.sh; {kubectl('apply -f -', c)}"
    stdin, stdout, stderr = client.exec_command(apply_cmd, timeout=120)
    stdin.write(manifest)
    stdin.channel.shutdown_write()
    rc = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    print(out.strip())
    if err.strip():
        print("[stderr]", err.strip()[:300])
    if rc != 0:
        raise RuntimeError("Secret apply 失败")

    verify(client, c)


def _our_pod(client, c) -> str:
    rc, out, _ = run(
        client, kubectl(f"-n {c['NAMESPACE']} get pods -l app={c['DEPLOY_NAME']} -o json", c),
        timeout=60,
    )
    for pod in json.loads(out).get("items", []):
        if pod.get("status", {}).get("phase") == "Running":
            return pod["metadata"]["name"]
    raise RuntimeError("无 Running 的我方 Pod")


def verify(client, c) -> None:
    # Secret 存在性 + key 非空（不回显 base64 明文）
    rc, out, _ = run(
        client,
        kubectl(f"-n {c['NAMESPACE']} get secret {SECRET_NAME} "
                f"-o jsonpath='{{.data.{SECRET_KEY}}}'", c),
        timeout=60,
    )
    b64 = out.strip()
    print(f"[secret] {SECRET_NAME}/{SECRET_KEY} 存在={rc == 0 and bool(b64)} "
          f"(base64 长度={len(b64)}，值不回显)")

    pod = _our_pod(client, c)
    rc, out, _ = run(
        client,
        kubectl(f"-n {c['NAMESPACE']} exec {pod} -- "
                f"sh -c 'printf \"%s\" \"${ENV_VAR}\" | wc -c'", c),
        timeout=60,
    )
    length = out.strip()
    print(f"[pod] {pod} env {ENV_VAR} 长度={length}（存在={rc == 0 and length not in ('', '0')}，值不回显）")
    write_evidence("secret-verify.txt",
                   f"secret={SECRET_NAME}/{SECRET_KEY} b64_len={len(b64)}\n"
                   f"pod={pod} env={ENV_VAR} value_len={length}\n")


def main() -> int:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "create"
    c = cfg()
    client = connect(c)
    try:
        if cmd == "create":
            create(client, c)
        elif cmd == "verify":
            verify(client, c)
        else:
            print(f"未知子命令: {cmd}")
            return 2
        return 0
    finally:
        client.close()


if __name__ == "__main__":
    sys.exit(main())
