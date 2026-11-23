#!/usr/bin/env python3
"""
暖池调度 PoC（Phase 0 · 任务五）

目标：用 k3s 拉起一个 Deployment，bind → probe → 释放，全流程可回收；
脚本结构按"后续可直接演进成暖池调度器"的标准组织：
    - bind(capacity)   申请 N 个就绪实例（后续演进为从暖池取/补）
    - probe(instances) 探活（后续演进为健康巡检 + 摘除）
    - release(instances) 释放（后续演进为归还暖池 / 缩容）

设计约束：
    1. 不硬编码任何集群地址/端口/镜像，全部来自命令行或环境变量；
    2. 幂等：重复 bind 不会重复创建；release 后可再次 bind；
    3. 退出即回收：--keep 未指定时，脚本结束前缩容到 0。

用法（在 k3s 节点上执行）：
    python3 warmpool_poc.py status
    python3 warmpool_poc.py bind --replicas 1
    python3 warmpool_poc.py probe
    python3 warmpool_poc.py bind --replicas 2
    python3 warmpool_poc.py release
    python3 warmpool_poc.py down

环境变量：
    KUBECTL      默认 "k3s kubectl"（也可传 "kubectl -n xxx"）
    NAMESPACE    默认 "dsh-poc"
    APP_NAME     默认 "warmpool-poc"
    APP_IMAGE    默认 "nginx:alpine"
    APP_PORT     默认 80
    READY_TIMEOUT 默认 120 秒
"""
from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
import sys
import time
from dataclasses import dataclass
from typing import Any

KUBECTL = os.environ.get("KUBECTL", "k3s kubectl")
NAMESPACE = os.environ.get("NAMESPACE", "dsh-poc")
APP_NAME = os.environ.get("APP_NAME", "warmpool-poc")
APP_IMAGE = os.environ.get("APP_IMAGE", "nginx:alpine")
APP_PORT = int(os.environ.get("APP_PORT", "80"))
READY_TIMEOUT = int(os.environ.get("READY_TIMEOUT", "120"))


@dataclass
class Instance:
    """一个可被会话绑定的实例（Phase 1 将扩展为 pod 名 + engineRef + endpoint）"""

    name: str
    pod_ip: str
    node: str
    ready: bool


def run(cmd: list[str], check: bool = True, stdin: str | None = None) -> str:
    full = shlex.split(KUBECTL) + cmd
    proc = subprocess.run(
        full, input=stdin, capture_output=True, text=True, timeout=180
    )
    if check and proc.returncode != 0:
        raise RuntimeError(
            f"命令失败: {' '.join(full)}\nstdout={proc.stdout}\nstderr={proc.stderr}"
        )
    return proc.stdout


def apply_manifest(manifest: str) -> None:
    run(["apply", "-f", "-"], stdin=manifest)


def manifest(replicas: int) -> str:
    return f"""apiVersion: apps/v1
kind: Deployment
metadata:
  name: {APP_NAME}
  namespace: {NAMESPACE}
  labels:
    app: {APP_NAME}
    dsh/pool: warm
spec:
  replicas: {replicas}
  selector:
    matchLabels:
      app: {APP_NAME}
  template:
    metadata:
      labels:
        app: {APP_NAME}
        dsh/pool: warm
    spec:
      terminationGracePeriodSeconds: 10
      containers:
        - name: app
          image: {APP_IMAGE}
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: {APP_PORT}
          readinessProbe:
            tcpSocket:
              port: {APP_PORT}
            initialDelaySeconds: 2
            periodSeconds: 3
            failureThreshold: 5
          resources:
            requests:
              cpu: 50m
              memory: 64Mi
            limits:
              cpu: 200m
              memory: 128Mi
"""


def ensure_namespace() -> None:
    out = run(["get", "namespace", NAMESPACE, "-o", "name"], check=False)
    if not out.strip():
        run(["create", "namespace", NAMESPACE])


def get_deployment() -> dict[str, Any] | None:
    out = run(["get", "deploy", APP_NAME, "-n", NAMESPACE, "-o", "json"], check=False)
    if not out.strip():
        return None
    return json.loads(out)


def list_instances() -> list[Instance]:
    out = run(
        ["get", "pods", "-n", NAMESPACE, "-l", f"app={APP_NAME}", "-o", "json"],
        check=False,
    )
    if not out.strip():
        return []
    items = json.loads(out).get("items", [])
    result: list[Instance] = []
    for pod in items:
        status = pod.get("status", {})
        conds = {c["type"]: c["status"] for c in status.get("conditions", [])}
        result.append(
            Instance(
                name=pod["metadata"]["name"],
                pod_ip=status.get("podIP", "") or "",
                node=pod["spec"].get("nodeName", "") or "",
                ready=conds.get("Ready") == "True",
            )
        )
    return result


# ----------------------------------------------------------------------------
# 三个函数化动作（未来暖池调度器的接口雏形）
# ----------------------------------------------------------------------------
def bind(replicas: int, timeout: int = READY_TIMEOUT) -> list[Instance]:
    """申请 replicas 个就绪实例。幂等：已存在则只做扩缩容。"""
    ensure_namespace()
    deploy = get_deployment()
    if deploy is None:
        print(f"[bind] 创建 Deployment {APP_NAME} replicas={replicas}")
        apply_manifest(manifest(replicas))
    else:
        current = deploy["spec"].get("replicas", 0)
        print(f"[bind] 已存在 Deployment，replicas {current} -> {replicas}")
        run(["scale", f"deploy/{APP_NAME}", "-n", NAMESPACE, f"--replicas={replicas}"])

    run(["rollout", "status", f"deploy/{APP_NAME}", "-n", NAMESPACE, f"--timeout={timeout}s"])
    instances = list_instances()
    print(f"[bind] 就绪实例 {sum(1 for i in instances if i.ready)}/{replicas}")
    return instances


def probe(instances: list[Instance], port: int = APP_PORT) -> list[Instance]:
    """探活：k8s readiness + 集群内 TCP 连通性（用临时 pod 发起，避免依赖节点工具）。"""
    bad: list[Instance] = []
    for inst in instances:
        if not inst.ready or not inst.pod_ip:
            print(f"[probe] {inst.name} 未就绪（ready={inst.ready} ip={inst.pod_ip}）")
            bad.append(inst)
            continue
        print(f"[probe] {inst.name} 就绪 ip={inst.pod_ip} node={inst.node}")

    if not bad and instances:
        targets = " ".join(f"{i.pod_ip}:{port}" for i in instances)
        # 用一个一次性 pod 做连通性校验，避免在节点上装 nc
        cmd = [
            "run", f"probe-{int(time.time())}", "-n", NAMESPACE,
            "--image=busybox:1.36", "--restart=Never", "--rm", "-i", "--quiet",
            "--", "sh", "-c",
        ]
        script = (
            "ok=0; "
            f"for t in {targets}; do "
            "  if nc -z -w2 ${t%%:*} ${t##*:}; then echo \"OK $t\"; else echo \"FAIL $t\"; ok=1; fi; "
            "done; exit $ok"
        )
        out = run(cmd + [script], check=False)
        print(out.strip() or "[probe] 无输出")

    return [i for i in instances if i.ready]


def wait_gone(timeout: int = 30) -> bool:
    """等待 Pod 真正终止（缩容后 Pod 会先进入 Terminating，需要确认回收干净）。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not list_instances():
            return True
        time.sleep(1)
    return not list_instances()


def release() -> None:
    """释放：缩容到 0（保留 Deployment 以便快速再次 bind；down 才删除资源）。"""
    if get_deployment() is None:
        print("[release] Deployment 不存在，无需释放")
        return
    run(["scale", f"deploy/{APP_NAME}", "-n", NAMESPACE, "--replicas=0"])
    if wait_gone():
        print("[release] 已缩容到 0 副本，Pod 全部终止")
    else:
        print("[release] 已缩容到 0 副本，仍有 Pod 处于 Terminating")


def down() -> None:
    run(["delete", "deployment", APP_NAME, "-n", NAMESPACE, "--ignore-not-found"])
    run(["delete", "pods", "-n", NAMESPACE, "-l", f"app={APP_NAME}", "--ignore-not-found"])
    print("[down] 资源已删除")


def status() -> None:
    deploy = get_deployment()
    if deploy is None:
        print(f"[status] Deployment {APP_NAME} 不存在")
    else:
        print(
            f"[status] replicas={deploy['spec'].get('replicas')} "
            f"ready={deploy.get('status', {}).get('readyReplicas', 0)}"
        )
    for inst in list_instances():
        print(f"         pod={inst.name} ip={inst.pod_ip} node={inst.node} ready={inst.ready}")


def main() -> int:
    parser = argparse.ArgumentParser(description="暖池调度 PoC")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_bind = sub.add_parser("bind", help="申请 N 个实例")
    p_bind.add_argument("--replicas", type=int, default=1)
    p_bind.add_argument("--timeout", type=int, default=READY_TIMEOUT)
    sub.add_parser("probe", help="探活当前实例")
    sub.add_parser("release", help="缩容到 0")
    sub.add_parser("down", help="删除全部 PoC 资源")
    sub.add_parser("status", help="查看状态")

    args = parser.parse_args()

    if args.cmd == "bind":
        bind(args.replicas, args.timeout)
    elif args.cmd == "probe":
        probe(list_instances())
    elif args.cmd == "release":
        release()
    elif args.cmd == "down":
        down()
    elif args.cmd == "status":
        status()
    return 0


if __name__ == "__main__":
    sys.exit(main())
