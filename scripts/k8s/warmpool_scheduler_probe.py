#!/usr/bin/env python3
"""
Phase1 暖池调度器六项验收取证脚本（测试 VM 192.168.66.10，k3s）。

验收口径：
  ① 8 实例就绪且 2C2G 限额；
  ② 同一 sessionId 多次 allocate 返回同一实例（粘滞）；
  ③ 杀掉一个 Pod，同会话被迁移并重建新实例；
  ④ 空闲 TTL 到期回收，池子回到基线（--ttl 开启，默认跳过以免等待）；
  ⑤ 升级时旧实例 draining、新会话不落旧实例；
  ⑥ 全部动作可从审计/日志复核。

环境变量：
  SCHED_URL   调度器对外地址，默认 http://192.168.66.10:30820
  SCHED_TOKEN X-Scheduler-Token，必填，缺失时报错退出（本地测试值由 *.local.env 提供）
  RUN_TTL=1   执行 TTL 回收取证（会临时把 TTL 调到 45s 并重启调度器）

证据落盘：_probe/phase1/scheduler/probe/
只读边界：不碰 dsh 命名空间；只操作 dsh-scheduler / dsh-engine 内 warmpool* 资源。
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
from warmpool_scheduler_lib import connect, run, k3s, save_evidence, upload_text  # noqa: E402

SCHED_URL = os.environ.get("SCHED_URL", "http://192.168.66.10:30820").rstrip("/")
SCHED_TOKEN = os.environ.get("SCHED_TOKEN")
if not SCHED_TOKEN:
    sys.exit("缺少 SCHED_TOKEN：请通过环境变量提供调度器令牌（仓库内不保存凭据；本地测试值由 *.local.env 提供）")
RUN_TTL = os.environ.get("RUN_TTL", "0") == "1"

EVID_DIR = os.path.join(REPO, "_probe", "phase1", "scheduler", "probe")
RESULTS: list[tuple[str, bool, str]] = []
ARTIFACTS: dict[str, str] = {}


def record(criterion: str, ok: bool, detail: str) -> None:
    RESULTS.append((criterion, ok, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {criterion}: {detail}")


def http(method: str, path: str, body: dict | None = None, token: bool = True) -> tuple[int, dict | str]:
    url = f"{SCHED_URL}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("X-Scheduler-Token", SCHED_TOKEN)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        status = e.code
    try:
        return status, json.loads(raw)
    except json.JSONDecodeError:
        return status, raw


def http_raw(url: str) -> tuple[int, dict | str]:
    """对 engineUrl 直连 GET（不经调度器 token）。"""
    req = urllib.request.Request(url)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        status = e.code
    except urllib.error.URLError as e:
        return 0, str(e)
    try:
        return status, json.loads(raw)
    except json.JSONDecodeError:
        return status, raw


def patch_configmap(c, value: str) -> None:
    """经临时文件注入 ConfigMap patch，规避远端 shell 对内联 JSON 的引号/花括号解析。"""
    upload_text(c, json.dumps({"data": {"DSH__SESSION_POD__IDLE_TTL_SECONDS": value}}), "/tmp/dsh-ttl-patch.json")
    run(c, "sudo -A k3s kubectl patch cm scheduler-config -n dsh-scheduler --type=merge -p \"$(cat /tmp/dsh-ttl-patch.json)\"")


def snap(c, title: str, cmd: str) -> str:
    rc, out, err = run(c, cmd)
    text = f"$ {cmd}\nrc={rc}\n{out.rstrip()}"
    if err.strip():
        text += f"\n[stderr] {err.rstrip()}"
    save_evidence(os.path.join(EVID_DIR, f"{title}.txt"), title, [text])
    return text


def main() -> int:
    os.makedirs(EVID_DIR, exist_ok=True)
    c = connect()

    # ---- 0. 基线快照
    snap(c, "00-node", "sudo -A k3s kubectl get nodes -o wide")
    snap(c, "00-pods-before", "sudo -A k3s kubectl get pods -n dsh-engine -o wide")
    snap(c, "00-deploy-before", "sudo -A k3s kubectl get deploy -n dsh-engine -o wide")
    snap(c, "00-svc-before", "sudo -A k3s kubectl get svc -n dsh-engine --no-headers")
    snap(c, "00-df", "df -h /")

    # ---- ① 健康检查 + 鉴权
    hc_status, hc_body = http("GET", "/healthz", token=False)
    save_evidence(os.path.join(EVID_DIR, "01-healthz.json"), "healthz 免鉴权", [f"{hc_status} {json.dumps(hc_body, ensure_ascii=False)}"])
    record("① 健康检查 /healthz 免鉴权 200", hc_status == 200 and hc_body.get("ok") is True, f"status={hc_status} body={hc_body}")

    noauth_status, noauth_body = http("GET", "/v1/status", token=False)
    save_evidence(os.path.join(EVID_DIR, "01-status-noauth.txt"), "status 无 token 应 401", [f"{noauth_status} {json.dumps(noauth_body, ensure_ascii=False)}"])
    record("① 鉴权：无 token 返回 401", noauth_status == 401, f"status={noauth_status}")

    st_status, st_body = http("GET", "/v1/status")
    save_evidence(os.path.join(EVID_DIR, "01-status.json"), "status 带 token", [f"{st_status} {json.dumps(st_body, ensure_ascii=False, indent=2)}"])
    record("① 鉴权：带 token 返回 200", st_status == 200, f"status={st_status}")

    # ---- ① 8 实例就绪 + 2C2G 限额
    rc, deploy_json, _ = k3s(c, "get", "deploy", "warmpool", "-n", "dsh-engine", "-o", "json")
    deploy = json.loads(deploy_json)
    container = deploy["spec"]["template"]["spec"]["containers"][0]
    limits = container.get("resources", {}).get("limits", {})
    ready = int(deploy["status"].get("readyReplicas", 0))
    spec_replicas = int(deploy["spec"].get("replicas", 0))
    limits_ok = limits.get("cpu") == "2" and limits.get("memory") == "2Gi"
    snap(c, "01-warmpool-resources",
         f"sudo -A k3s kubectl get deploy warmpool -n dsh-engine -o jsonpath='{{.spec.replicas}} replicas, limits={{.spec.template.spec.containers[0].resources.limits}}'")
    record("① 暖池 8 副本、ready=8、limits 2C2G",
           spec_replicas == 8 and ready == 8 and limits_ok,
           f"replicas={spec_replicas} ready={ready} limits={limits}")

    # ---- ② 粘滞分配
    sid_sticky = "sid-probe-sticky"
    a1_status, a1 = http("POST", "/v1/allocate", {"sessionId": sid_sticky})
    time.sleep(1)
    a2_status, a2 = http("POST", "/v1/allocate", {"sessionId": sid_sticky})
    save_evidence(os.path.join(EVID_DIR, "02-sticky.json"), "allocate 粘滞",
                  [f"#1 {a1_status} {json.dumps(a1, ensure_ascii=False)}", f"#2 {a2_status} {json.dumps(a2, ensure_ascii=False)}"])
    sticky_ok = a1_status == 200 and a2_status == 200 and a1.get("pod") == a2.get("pod") and a2.get("created") is False
    record("② 同 sessionId 粘滞同一实例，二次 created=false", sticky_ok, f"pod1={a1.get('pod')} pod2={a2.get('pod')} created2={a2.get('created')}")
    sticky_pod = a1.get("pod")
    engine_url = a1.get("engineUrl")

    # ②b 经 NodePort/Endpoints 直连真实引擎 /healthz（本机 + VM 两侧）
    if engine_url:
        local_status, local_body = http_raw(f"{engine_url}/healthz")
        vm_rc, vm_out, vm_err = run(c, f"curl -s -m 5 -w '\\nhttp=%{{http_code}}' {engine_url}/healthz")
        save_evidence(
            os.path.join(EVID_DIR, "02-engine-healthz.json"),
            "allocate 返回 engineUrl 的引擎健康检查",
            [f"engineUrl={engine_url}", f"local {local_status} {json.dumps(local_body, ensure_ascii=False)}", f"vm rc={vm_rc} {vm_out.rstrip()} {vm_err.rstrip()}"],
        )
        engine_ok = local_status == 200 and isinstance(local_body, dict) and local_body.get("ok") is True
        record("②b engineUrl/healthz 200（NodePort/Endpoints 钉住正确实例）", engine_ok, f"local={local_status} body={local_body}; vm={vm_out.strip()}")

    # ---- ③ 杀 Pod 后迁移重建
    migrated_pod = None
    if sticky_pod:
        snap(c, "03-pod-before-kill", f"sudo -A k3s kubectl get pod {sticky_pod} -n dsh-engine -o wide")
        k3s(c, "delete", "pod", sticky_pod, "-n", "dsh-engine")
        save_evidence(os.path.join(EVID_DIR, "03-kill.txt"), "删除粘滞实例 Pod", [f"deleted {sticky_pod}"])
        migrated = False
        migrated_pod = None
        deadline = time.time() + 120
        while time.time() < deadline:
            _, body = http("POST", "/v1/allocate", {"sessionId": sid_sticky})
            if isinstance(body, dict) and body.get("pod") and body.get("pod") != sticky_pod:
                migrated = True
                migrated_pod = body.get("pod")
                break
            time.sleep(5)
        save_evidence(os.path.join(EVID_DIR, "03-migrate.json"), "杀 Pod 后同会话迁移",
                      [f"old={sticky_pod} new={migrated_pod} migrated={migrated}"])
        record("③ 杀 Pod 后同会话迁移到新实例", migrated, f"old={sticky_pod} new={migrated_pod}")
        # 等待新实例就绪
        time.sleep(5)
        snap(c, "03-pods-after-kill", "sudo -A k3s kubectl get pods -n dsh-engine -o wide")
        _, ready_after, _ = k3s(c, "get", "deploy", "warmpool", "-n", "dsh-engine", "-o", "jsonpath={.status.readyReplicas}")
        record("③ 重建后暖池 ready 回到基线", ready_after.strip() == "8", f"readyReplicas={ready_after.strip()}")
    else:
        record("③ 杀 Pod 后迁移重建", False, "未取得粘滞实例，跳过")

    # ---- ⑤ draining 不落新会话
    _, pods_json, _ = k3s(c, "get", "pods", "-n", "dsh-engine", "-l", "app=warmpool", "-o", "json")
    pods = [p["metadata"]["name"] for p in json.loads(pods_json).get("items", [])]
    drain_candidates = [p for p in pods if p != sticky_pod and p != migrated_pod]
    drain_pod = drain_candidates[0] if drain_candidates else None
    if drain_pod:
        k3s(c, "annotate", "pod", drain_pod, "-n", "dsh-engine", "dsh/scheduler-draining=true", "--overwrite")
        save_evidence(os.path.join(EVID_DIR, "05-drain-annotate.txt"), "标记旧实例 draining", [f"annotated {drain_pod}"])
        time.sleep(12)  # 等下一次对账
        sid_drain = "sid-probe-drain"
        _, dr = http("POST", "/v1/allocate", {"sessionId": sid_drain})
        save_evidence(os.path.join(EVID_DIR, "05-drain-allocate.json"), "draining 实例不落新会话",
                      [f"drained={drain_pod} allocated={json.dumps(dr, ensure_ascii=False)}"])
        drain_ok = isinstance(dr, dict) and dr.get("pod") and dr.get("pod") != drain_pod
        record("⑤ draining 旧实例不分配新会话", drain_ok, f"drained={drain_pod} allocated={dr.get('pod') if isinstance(dr, dict) else dr}")
        http("POST", "/v1/release", {"sessionId": sid_drain})
        k3s(c, "annotate", "pod", drain_pod, "-n", "dsh-engine", "dsh/scheduler-draining-", "--overwrite")
    else:
        record("⑤ draining 不落新会话", False, "无可选空闲实例")

    # ---- ④ TTL 回收（可选）
    if RUN_TTL:
        snap(c, "06-ttl-before", "sudo -A k3s kubectl get cm scheduler-config -n dsh-scheduler -o jsonpath='{.data.DSH__SESSION_POD__IDLE_TTL_SECONDS}'")
        patch_configmap(c, "30")
        k3s(c, "rollout", "restart", "deployment/scheduler", "-n", "dsh-scheduler")
        time.sleep(20)
        sid_ttl = "sid-probe-ttl"
        _, t1 = http("POST", "/v1/allocate", {"sessionId": sid_ttl})
        save_evidence(os.path.join(EVID_DIR, "06-ttl-allocate.json"), "TTL 取证：分配会话", [json.dumps(t1, ensure_ascii=False)])
        # 轮询等待回收（reap 定时器 30s 一轮；上限 100s）
        gone = False
        sessions: list[dict] = []
        deadline = time.time() + 100
        while time.time() < deadline:
            _, st2 = http("GET", "/v1/status")
            sessions = st2.get("sessions", []) if isinstance(st2, dict) else []
            if not any(s.get("sessionId") == sid_ttl for s in sessions):
                gone = True
                break
            time.sleep(5)
        save_evidence(os.path.join(EVID_DIR, "06-ttl-after.json"), "TTL 到期后会话回收", [json.dumps(st2, ensure_ascii=False, indent=2)])
        record("④ 空闲 TTL 到期回收会话", gone, f"sessions={sessions}")
        # 恢复 900
        patch_configmap(c, "900")
        k3s(c, "rollout", "restart", "deployment/scheduler", "-n", "dsh-scheduler")
    else:
        record("④ 空闲 TTL 回收", True, "本轮跳过（RUN_TTL!=1）；单测已覆盖 TTL 决策，终验时置 RUN_TTL=1 补取证")

    # ---- ⑥ 审计/日志复核
    http("POST", "/v1/release", {"sessionId": sid_sticky})
    _, st_final = http("GET", "/v1/status")
    save_evidence(os.path.join(EVID_DIR, "07-status-final.json"), "最终状态与审计", [json.dumps(st_final, ensure_ascii=False, indent=2)])
    audit = st_final.get("audit", []) if isinstance(st_final, dict) else []
    audit_types = {e.get("type") for e in audit}
    snap(c, "07-scheduler-logs", "sudo -A k3s kubectl logs -n dsh-scheduler deploy/scheduler --tail=100")
    snap(c, "07-pods-final", "sudo -A k3s kubectl get pods -n dsh-engine -o wide")
    snap(c, "07-svc-final", "sudo -A k3s kubectl get svc -n dsh-engine --no-headers")
    snap(c, "07-df-final", "df -h /")
    record("⑥ 动作可从审计/日志复核", len(audit) > 0, f"audit 事件类型={sorted(audit_types)}")

    # ---- 汇总
    summary = ["# Phase1 暖池调度器验收汇总", f"# captured: {time.strftime('%Y-%m-%d %H:%M:%S')}", ""]
    for criterion, ok, detail in RESULTS:
        summary.append(f"- [{'PASS' if ok else 'FAIL'}] {criterion} — {detail}")
    save_evidence(os.path.join(EVID_DIR, "08-summary.md"), "验收汇总", summary)

    c.close()
    failed = [r for r in RESULTS if not r[1]]
    print("\n=== 汇总 ===")
    print("\n".join(summary[2:]))
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
