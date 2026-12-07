#!/usr/bin/env bash
# B31-I01：把 B30 手搓的「VM 树同步」规程固化成一条命令。
#
# 三个子命令：
#   sync <ref>   本地 git archive（LF）→ scp 到 VM /tmp/b31-<sha>.tar →
#                VM 上解包到 $TREE_DIR → 原位回填 C7 六行 → CRLF 防线检查。
#   verify <ref> 对「本地 archive 解包结果」与「VM 树」分别算内容指纹并比对，
#                一致打印 VERIFY_OK drift=0；不一致打印 DRIFT files=<n>: <path…>，退出码非 0。
#   c7           只在 VM 上幂等回填 C7 六行（不动其它文件）。
#
# 边界（与 B30 手搓规程一致，不越界）：
#   * 不重启 / 删除任何在跑容器，不做 compose down；
#   * 不删除 $TREE_DIR 里不在 tar 内的文件，只列出作为提示（EXTRA）；
#   * C7 凭据只从 VM 上的 ~/.dsh-secrets/creds.env 与树内既有 .env 读取，
#     脚本绝不打印明文、绝不把凭据写进仓库。
#
# 环境变量（均有默认值，可覆盖）：
#   VM_HOST   默认 192.168.66.10
#   VM_USER   默认 raticat
#   VM_KEY    默认 C:/Users/MR/.dsh-secrets/id_ed25519_dsh
#   TREE_DIR  默认 /home/raticat/dsh-b30（VM 上的源码树，无 .git）
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || pwd)

VM_HOST="${VM_HOST:-192.168.66.10}"
VM_USER="${VM_USER:-raticat}"
VM_KEY="${VM_KEY:-C:/Users/MR/.dsh-secrets/id_ed25519_dsh}"
TREE_DIR="${TREE_DIR:-/home/raticat/dsh-b30}"

SSH_OPTS=(-i "$VM_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)

# ---------------------------------------------------------------------------
# 远端（VM）半体：随 ssh `bash -s` 下发，在 VM 上执行。
# ---------------------------------------------------------------------------
write_remote_body() {
  local body="$1"
  cat > "$body" <<'REMOTE_EOF'
#!/usr/bin/env bash
# sync-vm.sh 远端半体 —— 由本机经 ssh bash -s 下发，勿单独在 VM 上跑。
set -euo pipefail

CMD="${1:?remote command required}"
TREE_DIR="${2:?TREE_DIR must be set}"
shift 2

is_excluded() {
  local rel="$1"
  case "$rel" in
    .env|*/.env) return 0 ;;
    .credentials*|*/.credentials*) return 0 ;;
    node_modules/*|*/node_modules/*) return 0 ;;
    .git/*|*/.git/*) return 0 ;;
  esac
  return 1
}

# 输出 `<sha256>  <relpath>`，按路径排序。
cmd_fingerprint() {
  local dir="$1" compose sha
  compose="$dir/deploy/compose/docker-compose.yml"
  (
    cd "$dir"
    if [ -f "$compose" ]; then
      # C7 块是 VM 本地补丁（仓库内没有），指纹时剔除 C7 变量行与其注释行。
      sha=$(grep -v -e 'DSH__C7__' -e '# C7 ' "$compose" | sha256sum | cut -d' ' -f1)
      printf '%s  %s\n' "$sha" "deploy/compose/docker-compose.yml"
    fi
    find . -type f \
      -not -path '*/node_modules/*' -not -path '*/.git/*' \
      -not -path '*/__pycache__/*' \
      -not -name '.env' -not -name '.credentials*' \
      -not -name '*.bak*' -not -name '*~' \
      -not -path './deploy/compose/docker-compose.yml' \
      -print0 | sort -z | xargs -0 -r sha256sum \
      | awk '{h=$1; p=$2; sub(/^\*/,"",p); sub(/^\.\//,"",p); print h "  " p}'
  ) | LC_ALL=C sort -k2
}

# 幂等回填 C7 六行；凭据只校验存在性，不回显值。
cmd_c7() {
  local compose="$TREE_DIR/deploy/compose/docker-compose.yml"
  local env_tree="$TREE_DIR/deploy/compose/.env"
  local env_secrets="$HOME/.dsh-secrets/creds.env"
  local src=""
  if [ -f "$env_secrets" ] && grep -q '^C7_INTERNAL_TOKEN=' "$env_secrets"; then
    src="secrets-env"
  elif [ -f "$env_tree" ] && grep -q '^C7_INTERNAL_TOKEN=' "$env_tree"; then
    src="tree-env"
  fi
  if [ -z "$src" ]; then
    echo "C7_MISSING_SOURCE: C7_INTERNAL_TOKEN not found in creds.env or tree .env" >&2
    exit 1
  fi
  if grep -q 'DSH__C7__ENABLED' "$compose"; then
    echo "C7_PRESENT"
    return 0
  fi
  python3 - "$compose" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1])
lines = p.read_text(encoding='utf-8').splitlines()
block = [
    '      # C7 只读 AG-UI 出口（#30 断线对账）',
    '      DSH__C7__ENABLED: "true"',
    '      DSH__C7__INTERNALTOKEN: ${C7_INTERNAL_TOKEN:?missing}',
    '      DSH__C7__ORGID: "corp"',
    '      DSH__C7__NATS__URL: "nats://nats:4222"',
    '      DSH__C7__NATS__STREAM: "DSH_SESSIONS"',
    '      DSH__C7__NATS__SUBJECTPREFIX: "dsh.session"',
]
idx = next(i for i, l in enumerate(lines) if l.strip() == 'DSH__ENGINE__ADAPTER: "dsh-bridge"')
lines[idx:idx] = block
p.write_text('\n'.join(lines) + '\n', encoding='utf-8')
PY
  local n
  n=$(grep -c 'DSH__C7__' "$compose" || true)
  if [ "$n" != "6" ]; then
    echo "C7_COUNT_BAD n=$n" >&2
    exit 1
  fi
  echo "C7_OK lines=6 src=$src"
}

cmd_extract() {
  local tarball="$1"
  mkdir -p "$TREE_DIR"
  tar -xf "$tarball" -C "$TREE_DIR"
  cmd_c7
  # CRLF 防线：同步后 VM 上所有 *.sh 不得含 CR。
  local dirty
  dirty=$(find "$TREE_DIR" -name '*.sh' -type f -print0 | xargs -0 grep -lU $'\r' 2>/dev/null || true)
  if [ -n "$dirty" ]; then
    echo "CRLF_DIRTY" >&2
    echo "$dirty" >&2
    exit 1
  fi
  echo "CRLF_CLEAN"
}

# 列出 VM 树里不在 tar 内的文件（仅提示，绝不删除）。
cmd_list_extra() {
  local tarball="$1" tmp_list
  tmp_list=$(mktemp)
  tar -tf "$tarball" | sed 's#^/##' | grep -v '/$' | sort -u > "$tmp_list"
  find "$TREE_DIR" -type f -print0 | while IFS= read -r -d '' f; do
    local rel
    rel="${f#"$TREE_DIR"/}"
    if is_excluded "$rel"; then continue; fi
    if ! grep -qxF "$rel" "$tmp_list"; then echo "$rel"; fi
  done | sort -u
  rm -f "$tmp_list"
}

case "$CMD" in
  fingerprint) cmd_fingerprint "$TREE_DIR" ;;
  c7) cmd_c7 ;;
  extract) cmd_extract "$1" ;;
  list-extra) cmd_list_extra "$1" ;;
  *) echo "unknown remote command: $CMD" >&2; exit 2 ;;
esac
REMOTE_EOF
}

run_remote() {
  local body cmd rc
  body=$(mktemp -t remote-b31-XXXXXX.sh)
  write_remote_body "$body"
  cmd="$1"; shift
  ssh "${SSH_OPTS[@]}" "$VM_USER@$VM_HOST" 'bash -s' -- "$cmd" "$TREE_DIR" "$@" < "$body" || rc=$?
  rm -f "$body"
  return "${rc:-0}"
}

# ---------------------------------------------------------------------------
# 本机（开发机）半体
# ---------------------------------------------------------------------------

# 本机目录指纹，口径与远端 cmd_fingerprint 完全一致。
local_fingerprint() {
  local dir="$1" compose sha
  compose="$dir/deploy/compose/docker-compose.yml"
  (
    cd "$dir"
    if [ -f "$compose" ]; then
      sha=$(grep -v -e 'DSH__C7__' -e '# C7 ' "$compose" | sha256sum | cut -d' ' -f1)
      printf '%s  %s\n' "$sha" "deploy/compose/docker-compose.yml"
    fi
    find . -type f \
      -not -path '*/node_modules/*' -not -path '*/.git/*' \
      -not -path '*/__pycache__/*' \
      -not -name '.env' -not -name '.credentials*' \
      -not -name '*.bak*' -not -name '*~' \
      -not -path './deploy/compose/docker-compose.yml' \
      -print0 | sort -z | xargs -0 -r sha256sum \
      | awk '{h=$1; p=$2; sub(/^\*/,"",p); sub(/^\.\//,"",p); print h "  " p}'
  ) | LC_ALL=C sort -k2
}

archive_ref() {
  local ref="$1" out="$2"
  git -C "$REPO_ROOT" -c core.autocrlf=false -c core.eol=lf archive --format=tar -o "$out" "$ref"
}

cmd_sync() {
  local ref="$1" sha tmp tarball files
  sha=$(git -C "$REPO_ROOT" rev-parse "$ref")
  tmp=$(mktemp -d)
  tarball="$tmp/b31-$sha.tar"
  archive_ref "$ref" "$tarball"
  files=$(tar -tf "$tarball" | grep -v '/$' | wc -l | tr -d ' ')

  scp "${SSH_OPTS[@]}" "$tarball" "$VM_USER@$VM_HOST:/tmp/b31-$sha.tar"
  run_remote extract "/tmp/b31-$sha.tar"

  echo "--- VM-only files (advisory only; nothing deleted) ---"
  run_remote list-extra "/tmp/b31-$sha.tar" || true

  rm -rf "$tmp"
  echo "SYNC_OK ref=$ref sha=$sha files=$files c7=6"
}

cmd_verify() {
  local ref="$1" sha tmp local_dir
  local -A L R
  local h p
  sha=$(git -C "$REPO_ROOT" rev-parse "$ref")
  tmp=$(mktemp -d)
  local_dir="$tmp/local"
  mkdir -p "$local_dir"
  archive_ref "$ref" "$tmp/a.tar"
  tar -xf "$tmp/a.tar" -C "$local_dir"

  local_fingerprint "$local_dir" > "$tmp/l.fp"
  run_remote fingerprint "$TREE_DIR" > "$tmp/r.fp"

  while read -r h p; do L[$p]="$h"; done < "$tmp/l.fp"
  while read -r h p; do R[$p]="$h"; done < "$tmp/r.fp"

  local -a drift=()
  for p in "${!L[@]}"; do
    if [ -z "${R[$p]+x}" ]; then
      drift+=("$p")
    elif [ "${L[$p]}" != "${R[$p]}" ]; then
      drift+=("$p")
    fi
  done
  for p in "${!R[@]}"; do
    if [ -z "${L[$p]+x}" ]; then drift+=("$p"); fi
  done

  rm -rf "$tmp"
  if [ "${#drift[@]}" -eq 0 ]; then
    echo "VERIFY_OK drift=0"
    return 0
  fi
  printf -v joined '%s ' "${drift[@]}"
  echo "DRIFT files=${#drift[@]}: $joined"
  return 1
}

usage() {
  sed -n '2,18p' "$0"
}

case "${1:-}" in
  sync)  cmd_sync "${2:?ref required}" ;;
  verify) cmd_verify "${2:?ref required}" ;;
  c7)    run_remote c7 ;;
  *) usage; exit 2 ;;
esac
