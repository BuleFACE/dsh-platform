"""
项10 真 PG 验收：在测试 VM 起临时 postgres，跑审计迁移 + 分区/脱敏/保留/查询检查，跑完清理。
只使用 dsh-* 资源，不碰 192.168.11.x。

用法：python scripts/audit/pg-audit-item10-vm.py
"""
import json
import os
import subprocess
import sys
import time

import paramiko

VM_HOST = os.environ.get("VM_HOST", "192.168.66.10")
VM_USER = os.environ.get("VM_USER", "raticat")
VM_PASS = os.environ.get("VM_PASS")
if not VM_PASS:
    sys.exit("缺少 VM_PASS：请通过环境变量提供测试 VM 口令（仓库内不保存凭据；本地测试值由 *.local.env 提供）")
CONTAINER = "dsh-audit-pg-tmp"
PG_PORT = "55433"
PG_IMAGE = os.environ.get("DSH_PG_IMAGE", "docker.m.daocloud.io/library/postgres:16-alpine")
PG_USER = "dsh"
PG_PASSWORD = "audit-pass"
PG_DB = "dsh_audit"

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
def _resolve_node_bin() -> str:
    """解析 node：优先 DSH_NODE_HOME，其次 PATH，再次仓库 tools/node-* 便携目录；找不到则清晰报错。"""
    import glob
    from shutil import which
    home = os.environ.get("DSH_NODE_HOME")
    if home:
        cand = os.path.join(home, "node.exe" if os.name == "nt" else "node")
        if os.path.exists(cand):
            return cand
    on_path = which("node")
    if on_path:
        return on_path
    tools_dir = os.path.join(REPO_ROOT, "tools")
    if os.path.isdir(tools_dir):
        hits = glob.glob(os.path.join(tools_dir, "node-*", "node.exe")) + \
               glob.glob(os.path.join(tools_dir, "node-*", "bin", "node"))
        if hits:
            return hits[0]
    raise SystemExit("未找到 Node：请设置 DSH_NODE_HOME，或将 node 前置到 PATH。")


NODE_BIN = _resolve_node_bin()
MIGRATE_JS = os.path.join(REPO_ROOT, "packages", "platform-core", "dist", "audit", "migrate.js")
CHECK_JS = os.path.join(REPO_ROOT, "scripts", "audit", "audit-pg-check.cjs")
EVIDENCE = os.path.join(REPO_ROOT, ".tmp", "item10")


def ssh_run(client, cmd, timeout=60):
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "ignore").strip()
    err = stderr.read().decode("utf-8", "ignore").strip()
    return stdout.channel.recv_exit_status(), out, err


def main():
    os.makedirs(EVIDENCE, exist_ok=True)
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(VM_HOST, username=VM_USER, password=VM_PASS, timeout=15)
    log = []
    try:
        rc, out, err = ssh_run(client, f"docker rm -f {CONTAINER}")
        log.append(f"[vm] 清理残留 rc={rc} {out} {err}".strip())
        run_cmd = (
            f"docker run -d --name {CONTAINER} -p {PG_PORT}:5432 "
            f"-e POSTGRES_USER={PG_USER} -e POSTGRES_PASSWORD={PG_PASSWORD} -e POSTGRES_DB={PG_DB} {PG_IMAGE}"
        )
        rc, out, err = ssh_run(client, run_cmd, timeout=180)
        if rc != 0:
            raise RuntimeError(f"临时 PG 启动失败: {err or out}")
        log.append(f"[vm] 临时 PG 已启动: {out}")

        for attempt in range(40):
            time.sleep(2)
            rc, out, _ = ssh_run(client, f"docker exec {CONTAINER} pg_isready -U {PG_USER} -d {PG_DB}")
            if rc == 0 and "accepting connections" in out:
                log.append(f"[vm] PG 就绪（第 {attempt + 1} 次）")
                break
        else:
            raise RuntimeError("PG 就绪超时")

        pg_url = f"postgres://{PG_USER}:{PG_PASSWORD}@{VM_HOST}:{PG_PORT}/{PG_DB}"
        env = os.environ.copy()
        env["DSH_ENV"] = "local"
        env["DSH__AUDIT__PG__ENABLED"] = "true"
        env["DSH__AUDIT__PG__URL"] = pg_url
        env["DSH__AUDIT__PG__POOLMAX"] = "5"
        env["DSH__AUDIT__PG__RETENTIONDAYS"] = "30"
        env["DSH__AUDIT__PG__PARTITIONBYMONTH"] = "true"
        env["TEMP"] = os.path.join(REPO_ROOT, ".tmp", "vitest-tmp")
        env["TMP"] = env["TEMP"]

        log.append("[local] 执行审计迁移 dist/audit/migrate.js")
        proc = subprocess.run([NODE_BIN, MIGRATE_JS], env=env, capture_output=True, text=True)
        log.append(proc.stdout.strip())
        if proc.stderr.strip():
            log.append("[stderr] " + proc.stderr.strip())
        if proc.returncode != 0:
            raise RuntimeError("审计迁移退出码非 0")

        log.append("[local] 执行真 PG 检查 audit-pg-check.cjs")
        check = subprocess.run([NODE_BIN, CHECK_JS], env=env, capture_output=True, text=True)
        log.append(check.stdout.strip())
        if check.stderr.strip():
            log.append("[stderr] " + check.stderr.strip())

        for sql in ["\\dt", "\\d+ audit_events", "SELECT count(*) FROM audit_events"]:
            rc, out, err = ssh_run(client, f"docker exec {CONTAINER} psql -U {PG_USER} -d {PG_DB} -c \"{sql}\"")
            log.append(f"[pg] {sql}\n{out}")
            if err:
                log.append("[pg stderr] " + err)

        result = {
            "vm": VM_HOST,
            "image": PG_IMAGE,
            "migrateRc": proc.returncode,
            "checkRc": check.returncode,
            "checkStdout": check.stdout.strip(),
        }
        rc_ok = proc.returncode == 0 and check.returncode == 0
        log.append("[result] " + json.dumps(result, ensure_ascii=False))
        with open(os.path.join(EVIDENCE, "audit-real-pg.log"), "w", encoding="utf-8") as f:
            f.write("\n".join(log) + "\n")
        with open(os.path.join(EVIDENCE, "audit-real-pg.json"), "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
        return 0 if rc_ok else 1
    finally:
        rc, out, _ = ssh_run(client, f"docker rm -f {CONTAINER}")
        log.append(f"[vm] 临时容器已删除 rc={rc} {out}".strip())
        with open(os.path.join(EVIDENCE, "audit-real-pg.log"), "a", encoding="utf-8") as f:
            f.write("\n".join(log[-1:]) + "\n")
        client.close()


if __name__ == "__main__":
    sys.exit(main())
