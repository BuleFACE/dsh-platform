"""
四库真实网关装配探针一键路径（BLK-4 / IMP-5 / IMP-6）。

流程：
1. 测试 VM 起临时 postgres 容器（dsh-e2e-pg-tmp，无数据卷，用完即删）；
2. 本地 Node24 跑 dist/fourlib/migrate.js（001 + 002，幂等，连接串走环境变量）；
3. 本地 Node24 跑 _probe/phase2/blockers/fourlib/probe-pg-gateway.cjs：
   真实 Nest ApplicationContext（AppModule 含 GatewayModule）解析 FOURLIB_GATEWAY，
   走 knowledge.list / memory.recall，并对 u2 携带 p1 / a1、未登记 p9 三个反例断言拒绝；
4. finally 删除临时容器，不触碰其它容器与生产网。

用法：python scripts/fourlib/pg-gateway-vm.py
"""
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

CONTAINER = "dsh-e2e-pg-tmp"
PG_PORT = "55432"
PG_IMAGE = "docker.m.daocloud.io/library/postgres:16-alpine"
PG_USER = "dsh"
PG_PASSWORD = "e2e-pass"
PG_DB = "dsh_e2e"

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
PLATFORM_CORE = os.path.join(REPO_ROOT, "packages", "platform-core")
PROBE = os.path.join(REPO_ROOT, "_probe", "phase2", "blockers", "fourlib", "probe-pg-gateway.cjs")


def mask(url: str) -> str:
    if "@" not in url:
        return url
    scheme, rest = url.split("://", 1)
    creds, host = rest.split("@", 1)
    if ":" in creds:
        user, _ = creds.split(":", 1)
        creds = f"{user}:******"
    return f"{scheme}://{creds}@{host}"


def ssh_run(client: paramiko.SSHClient, cmd: str, timeout: int = 60):
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "ignore").strip()
    err = stderr.read().decode("utf-8", "ignore").strip()
    rc = stdout.channel.recv_exit_status()
    return rc, out, err


def ensure_cleanup(client: paramiko.SSHClient) -> None:
    rc, out, err = ssh_run(client, f"docker rm -f {CONTAINER}")
    print(f"[vm] cleanup stale container rc={rc} {out} {err}".strip())


def start_pg(client: paramiko.SSHClient) -> str:
    ensure_cleanup(client)
    run_cmd = (
        f"docker run -d --name {CONTAINER} "
        f"-p {PG_PORT}:5432 "
        f"-e POSTGRES_USER={PG_USER} "
        f"-e POSTGRES_PASSWORD={PG_PASSWORD} "
        f"-e POSTGRES_DB={PG_DB} "
        f"{PG_IMAGE}"
    )
    rc, out, err = ssh_run(client, run_cmd, timeout=120)
    if rc != 0:
        raise RuntimeError(f"临时 PG 容器启动失败: {err or out}")
    print(f"[vm] 临时 PG 容器已启动: {out}")

    for attempt in range(30):
        time.sleep(2)
        rc, out, err = ssh_run(client, f"docker exec {CONTAINER} pg_isready -U {PG_USER} -d {PG_DB}")
        if rc == 0 and "accepting connections" in out:
            print(f"[vm] PG 就绪（第 {attempt + 1} 次探测）: {out}")
            return f"postgres://{PG_USER}:{PG_PASSWORD}@{VM_HOST}:{PG_PORT}/{PG_DB}"
        print(f"[vm] 等待 PG 就绪… ({attempt + 1}/30) {out} {err}".strip())
    raise RuntimeError("临时 PG 就绪超时")


def run_step(args, pg_url: str) -> int:
    env = os.environ.copy()
    env["DSH_E2E_PG_URL"] = pg_url
    env["DSH__FOURLIB__PG__URL"] = pg_url
    env["DSH__FOURLIB__PG__ENABLED"] = "true"
    env["DSH_ENV"] = "test"
    env["DSH__FACADE__APIKEY"] = "pg-probe-only-key"
    env["DSH__AUDIT__INGESTOKEN"] = "pg-probe-internal-token"
    env["TMP"] = os.path.join(REPO_ROOT, ".tmp", "blockers-fourlib")
    env["TEMP"] = env["TMP"]
    os.makedirs(env["TMP"], exist_ok=True)
    print(f"[local] RUN {' '.join(args)}  PG={mask(pg_url)}")
    return subprocess.run(args, cwd=PLATFORM_CORE, env=env).returncode


def main() -> int:
    external_url = os.environ.get("DSH_E2E_PG_URL")
    client = None
    started_here = False
    pg_url = external_url

    if not pg_url:
        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        client.connect(VM_HOST, username=VM_USER, password=VM_PASS, timeout=15)
        pg_url = start_pg(client)
        started_here = True

    rc = 1
    try:
        rc = run_step([NODE_BIN, os.path.join("dist", "fourlib", "migrate.js")], pg_url)
        if rc != 0:
            raise RuntimeError(f"迁移失败 rc={rc}")
        rc = run_step([NODE_BIN, PROBE], pg_url)
    finally:
        if started_here and client is not None:
            ensure_cleanup(client)
            client.close()
            print("[vm] 临时 PG 容器已删除")
    return rc


if __name__ == "__main__":
    sys.exit(main())
