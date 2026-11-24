"""
四库迁移 runner 真 PG 验证：在 VM 临时 postgres 容器上执行 `dist/fourlib/migrate.js`，
核对 001 资源表 + 002 归属表（主键/外键/索引/CHECK）落库，跑完删除临时容器。

用法：
    python scripts/fourlib/pg-migrate-vm.py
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
MIGRATE_JS = os.path.join(REPO_ROOT, "packages", "platform-core", "dist", "fourlib", "migrate.js")


def ssh_run(client, cmd, timeout=60):
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "ignore").strip()
    err = stderr.read().decode("utf-8", "ignore").strip()
    return stdout.channel.recv_exit_status(), out, err


def main():
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(VM_HOST, username=VM_USER, password=VM_PASS, timeout=15)

    try:
        rc, out, err = ssh_run(client, f"docker rm -f {CONTAINER}")
        print(f"[vm] 清理残留 rc={rc} {out} {err}".strip())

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
            raise RuntimeError(f"临时 PG 启动失败: {err or out}")
        print(f"[vm] 临时 PG 容器已启动: {out}")

        for attempt in range(30):
            time.sleep(2)
            rc, out, _ = ssh_run(client, f"docker exec {CONTAINER} pg_isready -U {PG_USER} -d {PG_DB}")
            if rc == 0 and "accepting connections" in out:
                print(f"[vm] PG 就绪（第 {attempt + 1} 次）")
                break
        else:
            raise RuntimeError("PG 就绪超时")

        pg_url = f"postgres://{PG_USER}:{PG_PASSWORD}@{VM_HOST}:{PG_PORT}/{PG_DB}"
        env = os.environ.copy()
        env["DSH_ENV"] = "local"
        env["DSH__FOURLIB__PG__ENABLED"] = "true"
        env["DSH__FOURLIB__PG__URL"] = pg_url
        env["TMP"] = os.path.join(REPO_ROOT, ".tmp", "blockers-fourlib")
        env["TEMP"] = env["TMP"]

        print("[local] 执行迁移 runner: node dist/fourlib/migrate.js")
        proc = subprocess.run([NODE_BIN, MIGRATE_JS], env=env, capture_output=True, text=True)
        print(proc.stdout.strip())
        if proc.stderr.strip():
            print("[stderr]", proc.stderr.strip())
        if proc.returncode != 0:
            raise RuntimeError("迁移 runner 退出码非 0")

        for sql in [
            "\\dt",
            "\\d fourlib_resources",
            "\\d fourlib_assistant_ownership",
            "\\d fourlib_project_ownership",
        ]:
            rc, out, err = ssh_run(
                client,
                f"docker exec {CONTAINER} psql -U {PG_USER} -d {PG_DB} -c \"{sql}\"",
            )
            print(f"[pg] {sql}\n{out}")
            if err:
                print("[pg stderr]", err)
        return 0
    finally:
        rc, out, _ = ssh_run(client, f"docker rm -f {CONTAINER}")
        print(f"[vm] 临时容器已删除 rc={rc} {out}".strip())
        client.close()


if __name__ == "__main__":
    sys.exit(main())
