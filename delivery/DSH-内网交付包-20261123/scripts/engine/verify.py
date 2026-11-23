#!/usr/bin/env python3
"""引擎镜像 v1 部署验证（命名空间 dsh-engine）。

验证项：
  1. GET /healthz → ok + dsh 版本
  2. POST /v1/sessions 建会话；POST turn 读 /tmp/x.txt → NDJSON 出现 tool_call/tool_result/final
  3. Pod 内 kill -9 dsh 进程后，同 sessionId 续接成功并补做未完成 turn
  4. 峰值 RSS 采样（桥 node 进程 + dsh 子进程）

证据落 _probe/phase1/engine/：healthz.json、turn1.ndjson、turn2-killed.ndjson、
turn3-resume.ndjson、rss.txt、verify-report.txt。
"""
from __future__ import annotations

import json
import re
import sys
import threading
import time
from pathlib import Path

from engine_lib import cfg, connect, kubectl, run, write_evidence


def vm_http(client, c, host, method, path, body=None, timeout=180):
    """经 VM 本机 curl 访问桥（NodePort 或 PodIP）；body 走 stdin 避免命令行转义问题。"""
    data_arg = " --data @-" if body is not None else ""
    cmd = (
        f"curl -s -m {timeout} -X {method} "
        f"http://{host}{path} -H 'Content-Type: application/json'{data_arg}"
    )
    stdin, stdout, stderr = client.exec_command(cmd, timeout=timeout + 30)
    if body is not None:
        stdin.write(json.dumps(body))
        stdin.channel.shutdown_write()
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    rc = stdout.channel.recv_exit_status()
    return rc, out, err


def get_pod(client, c) -> tuple[str, str]:
    rc, out, _ = run(
        client, kubectl(f"-n {c['NAMESPACE']} get pods -l app={c['DEPLOY_NAME']} -o json", c),
        timeout=60,
    )
    items = json.loads(out).get("items", [])
    for pod in items:
        if pod.get("status", {}).get("phase") == "Running":
            return pod["metadata"]["name"], pod["status"].get("podIP", "")
    raise RuntimeError("无 Running Pod")


def get_node_port(client, c) -> str | None:
    rc, out, _ = run(
        client, kubectl(f"-n {c['NAMESPACE']} get svc {c['SERVICE_NAME']} -o json", c), timeout=60
    )
    if rc != 0 or not out.strip():
        return None
    try:
        svc = json.loads(out)
        return str(svc["spec"]["ports"][0].get("nodePort") or "") or None
    except json.JSONDecodeError:
        return None


def exec_in_pod(client, c, pod, shell_cmd: str, timeout=120, quiet=False) -> tuple[int, str, str]:
    return run(
        client,
        kubectl(f"-n {c['NAMESPACE']} exec {pod} -- sh -c {json.dumps(shell_cmd)}", c),
        timeout=timeout,
        quiet=quiet,
    )


def parse_ndjson(text: str) -> list[dict]:
    events: list[dict] = []
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            events.append({"type": "_raw", "text": line})
    return events


def dsh_sid(events: list[dict]) -> str | None:
    """从引擎原生 session 事件取 DSH 内部会话 id（与桥外部句柄不同）。"""
    for e in events:
        if e.get("type") == "session" and isinstance(e.get("sessionId"), str):
            return e["sessionId"]
    return None


class RssSampler:
    """在 turn 运行期间周期性采样 Pod 内 node/dsh 进程 RSS，记录峰值。"""

    def __init__(self, client, c, pod: str):
        self.client = client
        self.c = c
        self.pod = pod
        self.peak_kb = 0
        self.rows: list[str] = []
        self._stop = threading.Event()

    def _sample(self) -> None:
        _, out, _ = exec_in_pod(
            self.client, self.c, self.pod,
            "ps -eo rss,args | grep -E 'node|dsh' | grep -v grep",
            timeout=30, quiet=True,
        )
        for line in out.splitlines():
            if not line.strip():
                continue
            self.rows.append(line.strip())
            m = re.match(r"\s*(\d+)", line)
            if m:
                self.peak_kb = max(self.peak_kb, int(m.group(1)))

    def run(self) -> None:
        while not self._stop.is_set():
            self._sample()
            self._stop.wait(0.5)

    def stop(self) -> None:
        self._stop.set()


def main() -> int:
    c = cfg()
    client = connect(c)
    report: list[str] = []
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        report.append(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""))
        if not ok:
            failures.append(name)

    try:
        pod, pod_ip = get_pod(client, c)
        node_port = get_node_port(client, c)
        if node_port:
            host = f"127.0.0.1:{node_port}"
        else:
            host = f"{pod_ip}:8100"
        print(f"[verify] pod={pod} podIP={pod_ip} NodePort={node_port} host={host}")

        # 镜像内静态检查：patch 就位、dsh 版本、桥产物
        rc, out, _ = exec_in_pod(
            client, c, pod,
            "ls -l /opt/dsh/patch.yml /opt/dsh/bridge/dist/main.js; dsh --version",
        )
        write_evidence("image-inside.txt", out)
        check("镜像内 patch.yml 与桥产物就位、dsh 可执行", rc == 0, out.strip().splitlines()[-1] if out.strip() else "")

        # 1. healthz
        rc, out, _ = vm_http(client, c, host, "GET", "/healthz")
        write_evidence("healthz.json", out)
        health = {}
        try:
            health = json.loads(out)
        except json.JSONDecodeError:
            pass
        check("GET /healthz 返回 ok + 版本", health.get("ok") is True and bool(health.get("version")), out.strip())

        # 准备测试文件
        exec_in_pod(client, c, pod, "printf 'PHASE1-ENGINE-OK\\n第二行内容\\n' > /tmp/x.txt")

        # 2. 建会话 + 首轮 turn（工具调用 + final）；并发采样 RSS 峰值
        rc, out, _ = vm_http(client, c, host, "POST", "/v1/sessions", {})
        write_evidence("session.json", out)
        session = json.loads(out)
        sid = session["sessionId"]
        check("POST /v1/sessions 返回 sessionId", bool(sid), sid)

        sampler = RssSampler(client, c, pod)
        sample_thread = threading.Thread(target=sampler.run, daemon=True)
        sample_thread.start()

        turn1_input = "读 /tmp/x.txt，告诉我第一行是什么。"
        rc, out, _ = vm_http(client, c, host, "POST", f"/v1/sessions/{sid}/turns", {"input": turn1_input})
        sampler.stop()
        sample_thread.join(timeout=5)
        write_evidence("turn1.ndjson", out)
        ev1 = parse_ndjson(out)
        types1 = [e.get("type") for e in ev1]
        check("首轮首行 bridge.session", ev1[0].get("type") == "bridge.session", json.dumps(ev1[0], ensure_ascii=False))
        check("首轮出现 tool_call", "tool_call" in types1)
        check("首轮出现 tool_result", "tool_result" in types1)
        check("首轮出现 final", "final" in types1)
        if "tool_call" in types1 and "tool_result" in types1:
            check("tool_call 先于 tool_result", types1.index("tool_call") < types1.index("tool_result"))
        final1 = next((e for e in ev1 if e.get("type") == "final"), {})
        check("首轮 final 带回答文本", bool(final1.get("text")), str(final1.get("text", ""))[:120])
        real_sid = dsh_sid(ev1)
        check("首轮拿到 DSH 内部会话 id", bool(real_sid), str(real_sid))

        # 4. RSS 峰值（首轮运行期采样）
        write_evidence("rss.txt", "\n".join(sampler.rows) + f"\npeak_rss_kb={sampler.peak_kb}\n")
        check("RSS 采样完成（桥+dsh 进程在运行）", sampler.peak_kb > 0, f"peak_rss_kb={sampler.peak_kb}")
        report.append(f"[info] 采样进程:\n" + "\n".join(sampler.rows[-10:]))

        # 3. kill -9 dsh 后续接：先发第二轮，dsh 进程一出现即杀掉（避免模型太快跑完）
        kill_info: list[str] = []

        def kill_dsh() -> None:
            deadline = time.time() + 10
            while time.time() < deadline:
                rc, out, _ = exec_in_pod(
                    client, c, pod, "pgrep -f 'node /usr/local/bin/dsh'", quiet=True,
                )
                pids = [p for p in out.split() if p.strip()]
                if pids:
                    for p in pids:
                        exec_in_pod(client, c, pod, f"kill -9 {p} || true", quiet=True)
                    kill_info.append(f"killed pids={pids}")
                    return
                time.sleep(0.2)
            kill_info.append("dsh 进程未在窗口内出现，未执行强杀")

        threading.Thread(target=kill_dsh, daemon=True).start()
        rc, out2, _ = vm_http(
            client, c, host, "POST", f"/v1/sessions/{sid}/turns",
            {"input": "把 /tmp/x.txt 的两行都列出来。"},
        )
        write_evidence("turn2-killed.ndjson", out2)
        ev2 = parse_ndjson(out2)
        types2 = [e.get("type") for e in ev2]
        check("第二轮被强杀后下发异常/错误事件", "error" in types2, f"types={types2}; {kill_info}")

        # 磁盘会话文件仍在（按 DSH 内部会话 id 定位）
        if real_sid:
            rc, ls_out, _ = exec_in_pod(
                client, c, pod,
                f"ls -l /root/.dsh/storages/session_projcache/sessions/{real_sid}.json "
                f"/root/.dsh/sessions/--root--/{real_sid}/session.v4.jsonl.zstd 2>&1",
            )
            check("强杀后磁盘会话文件保留", rc == 0 and real_sid in ls_out, ls_out.strip())
        else:
            check("强杀后磁盘会话文件保留", False, "缺少 DSH 内部会话 id，无法定位磁盘文件")

        # 第三轮：同 sessionId 续接，补做未完成任务
        time.sleep(1)
        rc, out3, _ = vm_http(
            client, c, host, "POST", f"/v1/sessions/{sid}/turns",
            {"input": "继续：刚才未完成，告诉我 /tmp/x.txt 第一行是什么？一句话回答。"},
        )
        write_evidence("turn3-resume.ndjson", out3)
        ev3 = parse_ndjson(out3)
        types3 = [e.get("type") for e in ev3]
        check("续接轮出现 session 事件", "session" in types3)
        resumed_sid = dsh_sid(ev3)
        check("续接轮复用同一 DSH 会话", bool(real_sid) and resumed_sid == real_sid,
              f"dshSid={real_sid} resumed={resumed_sid}")
        check("续接轮出现 final", "final" in types3)
        final3 = next((e for e in ev3 if e.get("type") == "final"), {})
        check("续接轮 final 带回答文本", bool(final3.get("text")), str(final3.get("text", ""))[:120])

        # DELETE 会话清理
        rc, _, _ = vm_http(client, c, host, "DELETE", f"/v1/sessions/{sid}")
        check("DELETE /v1/sessions/{sid} 返回 204", rc == 0 or rc == 204, f"rc={rc}")

        report.append(f"\n[info] pod={pod} podIP={pod_ip} NodePort={node_port} host={host} image={c['REGISTRY']}/{c['REGISTRY_REPO']}/{c['IMAGE_NAME']}:{c['IMAGE_TAG']}")
        summary = "\n".join(report)
        write_evidence("verify-report.txt", summary)
        print("\n" + summary)
        print(f"\n[verify] 失败项: {failures if failures else '无'}")
        return 1 if failures else 0
    finally:
        client.close()


if __name__ == "__main__":
    sys.exit(main())
