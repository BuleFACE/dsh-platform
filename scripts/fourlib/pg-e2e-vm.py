"""
四库真 PG 集成测试一键路径（BLK-4 / IMP-5 / IMP-6）。

流程：
1. 在测试 VM（192.168.66.10）启动一个临时 postgres 容器（命名 dsh-e2e-pg-tmp，
   无数据卷，用完即删）；镜像复用 VM 本地已有的 postgres:16-alpine，不拉取新镜像；
2. 等待 PG 就绪后，在本地用 Node24 跑 fourlib PG 集成测试（DSH_E2E_PG_URL 注入）；
3. 无论测试成败，finally 删除临时容器，不触碰其它项目容器 / 命名空间 / 生产网。

用法：
    python scripts/fourlib/pg-e2e-vm.py
环境变量可覆盖：VM_HOST / VM_USER / VM_PASS / DSH_E2E_PG_URL（自带则跳过起容器）。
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
VITEST = os.path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs")
PLATFORM_CORE = os.path.join(REPO_ROOT, "packages", "platform-core")
TEST_FILE = os.path.join("src", "fourlib", "fourlib.pg.integration.test.ts")


def mask(url: str) -> str:
    """连接串脱敏：口令替换为 ******，回执与日志不落明文。"""
    if "@" not in url:
        return url
    scheme, rest = url.split("://", 1)
    creds, host = rest.split("@", 1)
    if ":" in creds:
        user, _ = creds.split(":", 1)
        creds = f"{user}:******"
    return f"{scheme}://{creds}@{host}"


def ssh_run(client: paramiko.SSHClient, cmd: str, timeout: int = 60) -> tuple[int, str, str]:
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

    ready = False
    for attempt in range(30):
        time.sleep(2)
        rc, out, err = ssh_run(
            client,
            f"docker exec {CONTAINER} pg_isready -U {PG_USER} -d {PG_DB}",
        )
        if rc == 0 and "accepting connections" in out:
            ready = True
            print(f"[vm] PG 就绪（第 {attempt + 1} 次探测）: {out}")
            break
        print(f"[vm] 等待 PG 就绪… ({attempt + 1}/30) {out} {err}".strip())
    if not ready:
        raise RuntimeError("临时 PG 就绪超时")

    return f"postgres://{PG_USER}:{PG_PASSWORD}@{VM_HOST}:{PG_PORT}/{PG_DB}"


def run_local_vitest(pg_url: str) -> int:
    env = os.environ.copy()
    env["DSH_E2E_PG_URL"] = pg_url
    env["TMP"] = os.path.join(REPO_ROOT, ".tmp", "blockers-fourlib")
    env["TEMP"] = env["TMP"]
    os.makedirs(env["TMP"], exist_ok=True)
    print(f"[local] DSH_E2E_PG_URL={mask(pg_url)}")
    proc = subprocess.run(
        [NODE_BIN, VITEST, "run", TEST_FILE],
        cwd=PLATFORM_CORE,
        env=env,
    )
    return proc.returncode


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
    else:
        print(f"[local] 使用外部 DSH_E2E_PG_URL={mask(pg_url)}，不在 VM 起容器")

    rc = 1
    try:
        rc = run_local_vitest(pg_url)
    finally:
        if started_here and client is not None:
            ensure_cleanup(client)
            client.close()
            print("[vm] 临时 PG 容器已删除")
    return rc


if __name__ == "__main__":
    sys.exit(main())
