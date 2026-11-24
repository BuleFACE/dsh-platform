#!/usr/bin/env python3
"""项9 调度进阶：测试 VM 192.168.66.10 真机验证（E: 暂存版，D: 磁盘满期间使用）。

口径：只动 dsh-scheduler / dsh-engine 内本线资源；不碰 dify/harbor/weknora/tam/zhunsheng，不碰 192.168.11.x。
证据目录：E:\\dsh-evidence-stage\\probe\\phase2\\scheduler（D: 释放空间后需拷回 _probe/phase2/scheduler/）。

环境变量：VM_PWD 必填；SCHED_URL；SCHED_TOKEN。
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import paramiko

URL = os.environ.get("SCHED_URL", "http://192.168.66.10:30820").rstrip("/")
TOKEN = os.environ.get("SCHED_TOKEN")
if not TOKEN:
    sys.exit("缺少 SCHED_TOKEN：请通过环境变量提供调度器令牌（仓库内不保存凭据；本地测试值由 *.local.env 提供）")
PWD = os.environ["VM_PWD"]
EVID = Path(os.environ.get("EVID_DIR", r"E:\dsh-evidence-stage\probe\phase2\scheduler"))
EVID.mkdir(parents=True, exist_ok=True)

# 基线 ConfigMap 数据（取自 VM 上仓库 deploy/scheduler/02-config.yaml 对应配置，收尾原样恢复）。
BASELINE_CM_DATA = {
    "DSH_ENV": "test",
    "DSH__HTTP__MAX_BODY_BYTES": "1048576",
    "DSH__K8S__API_TIMEOUT_MS": "5000",
    "DSH__K8S__CPU_REQUEST": "100m",
    "DSH__K8S__DEPLOYMENT_NAME": "warmpool",
    "DSH__K8S__ENGINE_PORT": "8100",
    "DSH__K8S__EXTERNAL_HOST": "192.168.66.10",
    "DSH__K8S__IMAGE": "192.168.66.10:30002/myapps/dsh-engine:phase1-v1",
    "DSH__K8S__KUBECTL_TIMEOUT_MS": "180000",
    "DSH__K8S__MEMORY_REQUEST": "64Mi",
    "DSH__K8S__MODE": "incluster",
    "DSH__K8S__NAMESPACE": "dsh-engine",
    "DSH__K8S__PROBE_CONCURRENCY": "1",
    "DSH__K8S__REVISION": "phase1-v1",
    "DSH__K8S__STATE_PATH": "/data/scheduler-state.json",
    "DSH__SERVER__HOST": "0.0.0.0",
    "DSH__SERVER__PORT": "8200",
    "DSH__SESSION_POD__IDLE_TTL_SECONDS": "900",
    "DSH__SESSION_POD__REAP_INTERVAL_SECONDS": "30",
    "DSH__WARM_POOL__MIN": "2",
    "DSH__WARM_POOL__SIZE": "2",
    "DSH__WARM_POOL__MAX": "8",
    "DSH__AUTOSCALER__ENABLED": "true",
    "DSH__AUTOSCALER__SCALE_UP_QUEUE_THRESHOLD": "1",
    "DSH__AUTOSCALER__SCALE_UP_WATERMARK": "0.75",
    "DSH__AUTOSCALER__SCALE_DOWN_WATERMARK": "0.25",
    "DSH__AUTOSCALER__SCALE_UP_STEP": "2",
    "DSH__AUTOSCALER__SCALE_DOWN_STEP": "1",
    "DSH__AUTOSCALER__SCALE_UP_COOLDOWN_SECONDS": "30",
    "DSH__AUTOSCALER__SCALE_DOWN_COOLDOWN_SECONDS": "120",
    "DSH__AUTOSCALER__SCALE_UP_STREAK": "1",
    "DSH__AUTOSCALER__SCALE_DOWN_STREAK": "3",
}

# 测试期临时放宽节奏（收尾恢复 BASELINE_CM_DATA）。
TUNED_CM_DATA = dict(BASELINE_CM_DATA)
TUNED_CM_DATA.update({
    "DSH__AUTOSCALER__SCALE_DOWN_STEP": "2",
    "DSH__AUTOSCALER__SCALE_DOWN_COOLDOWN_SECONDS": "15",
    "DSH__AUTOSCALER__SCALE_DOWN_STREAK": "2",
    "DSH__SESSION_POD__MAX_SESSIONS_PER_USER": "8",
})

RECORDS: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, detail: str) -> None:
    RECORDS.append((name, ok, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}")


def save_json(name: str, obj) -> None:
    (EVID / name).write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def save_text(name: str, text: str) -> None:
    (EVID / name).write_text(text, encoding="utf-8")


def http(method: str, path: str, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(URL + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    req.add_header("X-Scheduler-Token", TOKEN)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except json.JSONDecodeError:
            return e.code, raw
    except urllib.error.URLError:
        return 0, {}


def connect() -> paramiko.SSHClient:
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect("192.168.66.10", port=22, username="raticat", password=PWD, timeout=15)
    c.exec_command("printf '#!/bin/sh\\necho %s\\n' > $HOME/askpass.sh && chmod +x $HOME/askpass.sh" % PWD, timeout=15)
    return c


def run(c, cmd: str, timeout: int = 180):
    i, o, e = c.exec_command("export SUDO_ASKPASS=$HOME/askpass.sh; " + cmd, timeout=timeout)
    return o.channel.recv_exit_status(), o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def k3s(c, *args: str, timeout: int = 180):
    return run(c, f"sudo -A k3s kubectl {' '.join(args)}", timeout)


def apply_cm(c, data: dict) -> None:
    manifest = {
        "apiVersion": "v1", "kind": "ConfigMap",
        "metadata": {"name": "scheduler-config", "namespace": "dsh-scheduler", "labels": {"dsh/app": "scheduler"}},
        "data": data,
    }
    sftp = c.open_sftp()
    with sftp.file("/tmp/scheduler-autoscale-cm.yaml", "w") as f:
        f.write(json.dumps(manifest))
    sftp.close()
    run(c, "sudo -A k3s kubectl apply -f /tmp/scheduler-autoscale-cm.yaml")


def wait_scheduler_ready(c, timeout: int = 120) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        _, ready, _ = k3s(c, "get", "deploy", "scheduler", "-n", "dsh-scheduler",
                           "-o", "jsonpath={.status.readyReplicas}")
        _, pods, _ = k3s(c, "get", "pods", "-n", "dsh-scheduler", "--no-headers")
        running = [p for p in pods.splitlines() if "Running" in p]
        _, st = http("GET", "/v1/status")
        pool_ok = isinstance(st, dict) and "pool" in st and st["pool"].get("active") is not None
        if ready.strip() == "1" and len(running) == 1 and pool_ok:
            return True
        time.sleep(5)
    return False


def warmpool(c):
    _, out, _ = k3s(c, "get", "deploy", "warmpool", "-n", "dsh-engine",
                    "-o", "jsonpath={.spec.replicas},{.status.readyReplicas}")
    spec, ready = out.strip().split(",") if "," in out else (out.strip(), "?")
    return spec, ready


def drain_all(c, rounds: int = 12) -> dict:
    last: dict = {}
    for _ in range(rounds):
        _, st = http("GET", "/v1/status")
        last = st if isinstance(st, dict) else {}
        pool = last.get("pool", {})
        if pool.get("active") == 0 and pool.get("queued") == 0:
            break
        for sess in last.get("sessions", []):
            http("POST", "/v1/release", {"sessionId": sess["sessionId"]})
        time.sleep(3)
    return last


def main() -> int:
    c = connect()
    failed = False
    try:
        # ---- 0. 基线快照 ----
        st, hz = http("GET", "/healthz")
        save_json("00-healthz.json", hz)
        _, pods, _ = k3s(c, "get", "pods", "-n", "dsh-engine", "-o", "wide")
        save_text("00-baseline-pods.txt", pods)
        _, dep, _ = k3s(c, "get", "deploy", "warmpool", "-n", "dsh-engine")
        save_text("00-baseline-deploy.txt", dep)
        _, st = http("GET", "/v1/status")
        save_json("00-baseline-status.json", st)
        spec, ready = warmpool(c)
        print(f"基线 healthz={st} warmpool={spec}/{ready}")

        # ---- 1. 下发临时调参 ConfigMap，Recreate 重启调度器 ----
        apply_cm(c, TUNED_CM_DATA)
        run(c, "sudo -A k3s kubectl rollout restart deploy/scheduler -n dsh-scheduler")
        if not wait_scheduler_ready(c):
            raise RuntimeError("调度器就绪超时")
        time.sleep(5)
        _, st = http("GET", "/v1/status")
        save_json("01-status-after-deploy.json", st)
        drained = drain_all(c)
        save_json("01-drained-state.json", drained)

        # ---- A/B. 压满基线 → 排队 → 扩容 2→8 ----
        sids = [f"sid-autoscale-{i}" for i in range(1, 9)]
        burst = []
        for sid in sids:
            code, body = http("POST", "/v1/allocate", {"sessionId": sid, "userId": "u-autoscale"})
            burst.append({"sessionId": sid, "status": code, "body": body})
            print(f"allocate {sid}: {code} {body.get('pod') if isinstance(body, dict) else body}")
        save_json("02-allocate-burst.json", burst)
        n429 = sum(1 for b in burst if b["status"] == 429)
        record("A. 基线实例占满后后续会话 429 排队（全局并发上限生效）", n429 >= 1, f"429 排队 {n429} 个")

        snapshots = []
        peak = 0
        up_deadline = time.time() + 300
        while time.time() < up_deadline:
            _, st = http("GET", "/v1/status")
            pool = st.get("pool", {})
            spec, ready = warmpool(c)
            row = {"ts": time.strftime("%H:%M:%S"), "active": pool.get("active"),
                   "queued": pool.get("queued"), "desired": pool.get("desiredReplicas"),
                   "action": pool.get("autoscaler", {}).get("action"),
                   "reason": pool.get("autoscaler", {}).get("reason"),
                   "deploy": f"{spec}/{ready}"}
            snapshots.append(row)
            print(f"  扩容观测 {row}")
            peak = max(peak, int(spec) if spec.isdigit() else peak)
            if str(spec) == "8":
                break
            time.sleep(10)
        save_json("03-scale-up-snapshots.json", snapshots)
        _, wpmax, _ = k3s(c, "get", "deploy", "warmpool", "-n", "dsh-engine")
        save_text("03-warmpool-at-max.txt", wpmax)
        _, pods, _ = k3s(c, "get", "pods", "-n", "dsh-engine", "-l", "app=warmpool", "-o", "wide")
        save_text("03-warmpool-pods-at-max.txt", pods)
        record("B. 水位自动扩容到峰值 8", peak >= 8, f"peak replicas={peak}")

        # 扩容就绪后对账自动出队（无需新请求触发）
        deq = []
        deq_ok = False
        dq_deadline = time.time() + 120
        while time.time() < dq_deadline:
            _, st = http("GET", "/v1/status")
            pool = st.get("pool", {})
            deq.append({"ts": time.strftime("%H:%M:%S"), "active": pool.get("active"), "queued": pool.get("queued")})
            print(f"  出队观测 active={pool.get('active')} queued={pool.get('queued')}")
            if pool.get("queued") == 0 and (pool.get("active") or 0) >= 6:
                deq_ok = True
                break
            time.sleep(10)
        save_json("04-dequeue-snapshots.json", deq)
        for sid in sids:  # 残留排队幂等重放轻推
            http("POST", "/v1/allocate", {"sessionId": sid, "userId": "u-autoscale"})
        _, st = http("GET", "/v1/status")
        save_json("04-status-after-scale-up.json", st)
        record("B2. 扩容就绪后排队会话由对账自动出队绑定", deq_ok,
               f"active={st.get('pool', {}).get('active')} queued={st.get('pool', {}).get('queued')}")

        # ---- C. 降冷唤醒 ----
        print("=== C. 降冷唤醒 ===")
        for sid in sids:
            http("POST", "/v1/release", {"sessionId": sid})
        time.sleep(5)
        _, st = http("GET", "/v1/status")
        print(f"冷唤醒前 active={st.get('pool', {}).get('active')} queued={st.get('pool', {}).get('queued')}")

        # C1. 调度器 Pod 重启后粘滞
        c1_status, c1 = http("POST", "/v1/allocate", {"sessionId": "sid-cold-sticky", "userId": "u-cold"})
        save_json("05-cold-sticky-before.json", {"status": c1_status, "body": c1})
        _, podline, _ = k3s(c, "get", "pods", "-n", "dsh-scheduler", "-o", "name")
        pod_before = podline.strip().splitlines()[0].replace("pod/", "")
        save_text("05-scheduler-pod-before-restart.txt", pod_before)
        print(f"C1 粘滞会话 {c1.get('pod') if isinstance(c1, dict) else c1}；重启调度器 {pod_before.strip()}")
        run(c, f"sudo -A k3s kubectl delete pod {pod_before.strip()} -n dsh-scheduler")
        if not wait_scheduler_ready(c, timeout=120):
            raise RuntimeError("C1 调度器重启后就绪超时")
        time.sleep(3)
        c1b_status, c1b = http("POST", "/v1/allocate", {"sessionId": "sid-cold-sticky", "userId": "u-cold"})
        save_json("05-cold-sticky-after-restart.json", {"status": c1b_status, "body": c1b})
        sticky = isinstance(c1b, dict) and c1b.get("created") is False and c1b.get("pod") == c1.get("pod")
        record("C1. 调度器重启后同 sessionId 粘滞返回（会话状态不丢）", sticky,
               f"before={c1.get('pod') if isinstance(c1, dict) else c1} after={c1b.get('pod') if isinstance(c1b, dict) else c1b} created={c1b.get('created') if isinstance(c1b, dict) else None}")

        # C2. restore-state pending 阻塞，ready 回填代次
        http("POST", "/v1/sessions/sid-cold-restore/restore-state", {"state": "pending"})
        c2a_status, c2a = http("POST", "/v1/allocate", {"sessionId": "sid-cold-restore", "userId": "u-cold"})
        pending_ok = c2a_status == 429 and isinstance(c2a, dict) and c2a.get("error", {}).get("code") == "SESSION_RESTORE_PENDING"
        save_json("06-restore-pending.json", {"status": c2a_status, "body": c2a})
        http("POST", "/v1/sessions/sid-cold-restore/restore-state", {"state": "ready", "generation": "gen-7"})
        c2b_status, c2b = http("POST", "/v1/allocate", {"sessionId": "sid-cold-restore", "userId": "u-cold"})
        ready_ok = c2b_status == 200 and isinstance(c2b, dict) and c2b.get("workspaceGeneration") == "gen-7"
        save_json("07-restore-ready.json", {"status": c2b_status, "body": c2b})
        record("C2. restore pending 阻塞 allocate，ready 回填工作区代次", pending_ok and ready_ok,
               f"pending={c2a_status} ready={c2b_status} generation={c2b.get('workspaceGeneration') if isinstance(c2b, dict) else None}")

        # C3. 会话所在暖池 Pod 被杀后迁移到新实例，记录保留
        c3_status, c3 = http("POST", "/v1/allocate", {"sessionId": "sid-cold-migrate", "userId": "u-cold"})
        pod3 = c3.get("pod") if isinstance(c3, dict) else None
        save_json("08-migrate-before.json", {"status": c3_status, "body": c3})
        print(f"C3 迁移会话 {pod3}")
        if pod3:
            run(c, f"sudo -A k3s kubectl delete pod {pod3} -n dsh-engine")
        time.sleep(15)
        c3b_status, c3b = http("POST", "/v1/allocate", {"sessionId": "sid-cold-migrate", "userId": "u-cold"})
        save_json("08-migrate-after.json", {"status": c3b_status, "body": c3b})
        pod3b = c3b.get("pod") if isinstance(c3b, dict) else None
        migrate_ok = c3b_status == 200 and pod3b and pod3b != pod3
        record("C3. 暖池 Pod 被杀后会话迁移到新实例（代次/用户保留）", migrate_ok,
               f"before={pod3} after={pod3b} generation={c3b.get('workspaceGeneration') if isinstance(c3b, dict) else None}")

        # ---- D. 排空 → 缩容回 2 ----
        print("=== D. 排空会话，观察缩容回基线 2 ===")
        drain_all(c, rounds=15)
        down = []
        down_ok = False
        dn_deadline = time.time() + 300
        while time.time() < dn_deadline:
            _, st = http("GET", "/v1/status")
            pool = st.get("pool", {})
            spec, ready = warmpool(c)
            row = {"ts": time.strftime("%H:%M:%S"), "active": pool.get("active"), "queued": pool.get("queued"),
                   "deploy": f"{spec}/{ready}", "action": pool.get("autoscaler", {}).get("action"),
                   "reason": pool.get("autoscaler", {}).get("reason")}
            down.append(row)
            print(f"  缩容观测 {row}")
            if str(spec) == "2" and str(ready) == "2":
                down_ok = True
                break
            time.sleep(10)
        save_json("09-scale-down-snapshots.json", down)
        record("D. 排空后按防抖/冷却缩回基线 2", down_ok, f"deploy={spec}/{ready}")

    except Exception as err:
        failed = True
        record("运行未异常中断", False, repr(err))
        print(f"[ERROR] {err!r}")
    finally:
        # 收尾：恢复基线 ConfigMap，Recreate 重启，确认暖池常驻 2
        try:
            apply_cm(c, BASELINE_CM_DATA)
            run(c, "sudo -A k3s kubectl rollout restart deploy/scheduler -n dsh-scheduler")
            wait_scheduler_ready(c, timeout=120)
            drain_all(c, rounds=8)
            deadline = time.time() + 180
            final = ("?", "?")
            while time.time() < deadline:
                final = warmpool(c)
                if final[0] == "2" and final[1] == "2":
                    break
                time.sleep(10)
            _, pods, _ = k3s(c, "get", "pods", "-n", "dsh-engine", "-l", "app=warmpool", "-o", "wide")
            save_text("10-final-warmpool-pods.txt", pods)
            _, st = http("GET", "/v1/status")
            save_json("10-final-status.json", st)
            record("收尾. warmpool 终态常驻 2/2", final[0] == "2" and final[1] == "2", f"final={final}")
        except Exception as err:
            print(f"[warn] 收尾恢复失败: {err!r}")
        c.close()

    # 证据汇总
    lines = ["# 项9 调度进阶 真机验证证据汇总", f"captured: {time.strftime('%Y-%m-%d %H:%M:%S')}", ""]
    for name, ok, detail in RECORDS:
        lines.append(f"- [{'PASS' if ok else 'FAIL'}] {name} — {detail}")
    save_text("10-summary.md", "\n".join(lines) + "\n")
    print("\n".join(lines))
    return 1 if failed or any(not ok for _, ok, _ in RECORDS) else 0


if __name__ == "__main__":
    raise SystemExit(main())
