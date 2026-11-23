#!/usr/bin/env python3
"""把引擎镜像 v1 部署到 k3s 新命名空间 dsh-engine（既有 dsh ns 只读复用，不改动）。

子命令：
    apply   渲染清单 -> kubectl apply -f -（凭据来自 Secret dsh-engine-secret，清单不含明文）
    status  查看 Deployment / Pod / Service 状态与 NodePort
    down    删除 Deployment 与 Service（保留 PVC，加 --purge-pvc 连 PVC 一并删除）

Secret 创建/核验见 inject_secret.py；生产环境应改用凭据服务注入（见 docs/engine-image-v1.md）。
"""
from __future__ import annotations

import json
import re
import sys
import time

from engine_lib import cfg, connect, image_tag, kubectl, run, write_evidence

MANIFEST_TEMPLATE = """apiVersion: v1
kind: Namespace
metadata:
  name: {namespace}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: {pvc}
  namespace: {namespace}
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: local-path
  resources:
    requests:
      storage: 2Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {deploy}
  namespace: {namespace}
  labels:
    app: {deploy}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: {deploy}
  template:
    metadata:
      labels:
        app: {deploy}
      # 调度线对账按 dsh/revision 判定 draining；标注当前修订，避免被误判为旧版本实例回收。
      annotations:
        dsh/revision: phase1-v1
    spec:
      containers:
        - name: engine
          image: {image}
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: {port}
          env:
            - name: DOUBAO_API_KEY
              valueFrom:
                secretKeyRef:
                  name: dsh-engine-secret
                  key: doubaoApiKey
                  optional: true
          volumeMounts:
            - name: data
              mountPath: /root/.dsh
          readinessProbe:
            httpGet:
              path: /healthz
              port: {port}
            initialDelaySeconds: 3
            periodSeconds: 3
            failureThreshold: 10
          livenessProbe:
            httpGet:
              path: /healthz
              port: {port}
            initialDelaySeconds: 10
            periodSeconds: 10
            failureThreshold: 3
          resources:
            requests:
              cpu: 50m
              memory: 64Mi
            limits:
              cpu: 500m
              memory: 512Mi
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: {pvc}
---
apiVersion: v1
kind: Service
metadata:
  name: {svc}
  namespace: {namespace}
spec:
  type: NodePort
  selector:
    app: {deploy}
  ports:
    - port: {port}
      targetPort: {port}
"""


def find_dsh_pod(client, c) -> str:
    rc, out, _ = run(client, kubectl("-n dsh get pods -o json", c), timeout=60)
    if rc != 0:
        raise RuntimeError("无法读取 dsh ns Pod 列表")
    items = json.loads(out).get("items", [])
    for pod in items:
        name = pod["metadata"]["name"]
        phase = pod.get("status", {}).get("phase", "")
        ready = all(
            cs.get("ready", False) for cs in pod.get("status", {}).get("containerStatuses", [])
        )
        if name.startswith("dsh-") and phase == "Running" and ready:
            return name
    raise RuntimeError("未找到 dsh ns 中 Running 且 Ready 的 Pod")


def extract_key(client, c, pod: str) -> str:
    rc, out, _ = run(
        client,
        kubectl(f"-n dsh exec {pod} -- cat /root/.dsh/.credentials.yaml", c),
        timeout=60,
    )
    if rc != 0:
        raise RuntimeError("读取既有 dsh Pod 凭据文件失败（只读）")
    for line in out.splitlines():
        m = re.search(r"DOUBAO_API_KEY[^:]*:\s*['\"]?([^'\"]\S*)['\"]?", line)
        if m:
            return m.group(1).strip()
    raise RuntimeError("凭据文件中未找到 DOUBAO_API_KEY")


def apply(client, c) -> None:
    # 凭据来自 Secret dsh-engine-secret（见 inject_secret.py），清单内不含明文。
    manifest = MANIFEST_TEMPLATE.format(
        namespace=c["NAMESPACE"],
        deploy=c["DEPLOY_NAME"],
        pvc=c["PVC_NAME"],
        svc=c["SERVICE_NAME"],
        port=c["BRIDGE_PORT"],
        image=image_tag(c),
    )
    write_evidence("deploy-manifest.redacted.yaml", manifest)

    apply_cmd = f"export SUDO_ASKPASS=$HOME/askpass.sh; {kubectl('apply -f -', c)}"
    stdin, stdout, stderr = client.exec_command(apply_cmd, timeout=120)
    stdin.write(manifest)
    stdin.channel.shutdown_write()
    rc = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    print(out.strip())
    if err.strip():
        print("[stderr]", err.strip()[:500])
    if rc != 0:
        raise RuntimeError("kubectl apply 失败")

    print("[apply] 等待 rollout 就绪 ...")
    rc, out, err = run(
        client,
        kubectl(f"rollout status deploy/{c['DEPLOY_NAME']} -n {c['NAMESPACE']} --timeout=180s", c),
        timeout=200,
    )
    if rc != 0:
        print("[apply] rollout 未就绪，导出状态证据")
        status_evidence(client, c)
        raise RuntimeError("Deployment 未在超时内就绪")

    status_evidence(client, c)


def status_evidence(client, c) -> dict:
    rc, pods, _ = run(
        client, kubectl(f"-n {c['NAMESPACE']} get pods -o wide", c), timeout=60, quiet=True
    )
    rc, svc, _ = run(
        client, kubectl(f"-n {c['NAMESPACE']} get svc {c['SERVICE_NAME']} -o json", c),
        timeout=60, quiet=True,
    )
    rc, deploy, _ = run(
        client, kubectl(f"-n {c['NAMESPACE']} get deploy {c['DEPLOY_NAME']} -o json", c),
        timeout=60, quiet=True,
    )
    node_port = ""
    try:
        svc_json = json.loads(svc)
        node_port = str(svc_json["spec"]["ports"][0].get("nodePort", ""))
    except Exception:
        pass
    write_evidence(
        "deploy-status.txt",
        f"=== pods -o wide ===\n{pods}\n=== svc ===\n{svc}\n=== nodePort={node_port} ===\n",
    )
    print(f"[status] NodePort={node_port}")
    return {"nodePort": node_port, "pods": pods, "deploy": deploy}


def down(client, c, purge_pvc: bool) -> None:
    run(client, kubectl(f"delete deploy {c['DEPLOY_NAME']} -n {c['NAMESPACE']} --ignore-not-found", c))
    run(client, kubectl(f"delete svc {c['SERVICE_NAME']} -n {c['NAMESPACE']} --ignore-not-found", c))
    if purge_pvc:
        run(client, kubectl(f"delete pvc {c['PVC_NAME']} -n {c['NAMESPACE']} --ignore-not-found", c))
    print("[down] 已删除 Deployment/Service" + (" 与 PVC" if purge_pvc else "（PVC 保留）"))


def main() -> int:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "apply"
    c = cfg()
    client = connect(c)
    try:
        if cmd == "apply":
            apply(client, c)
        elif cmd == "status":
            status_evidence(client, c)
        elif cmd == "down":
            down(client, c, "--purge-pvc" in sys.argv)
        else:
            print(f"未知子命令: {cmd}")
            return 2
        return 0
    finally:
        client.close()


if __name__ == "__main__":
    sys.exit(main())
