#!/usr/bin/env bash
# B29 演示脚本公共层：断言、HTTP 封装、JSON 取值、步骤记账。
# 只依赖 bash + curl + python3（演示机/测试 VM 都有；容器内没有 curl，所以脚本在宿主跑）。
set -uo pipefail

: "${DSH_BASE_URL:=http://127.0.0.1:30180}"
: "${ORG_A:=org-a}"
: "${ORG_B:=org-b}"
: "${DSH_CLI:=dsh}"

DEMO_LOG_DIR="${DEMO_LOG_DIR:-./demo-out}"
mkdir -p "$DEMO_LOG_DIR"

PASS_COUNT=0
FAIL_COUNT=0
FAILED_STEPS=()

_ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

log()  { printf '[%s] %s\n' "$(_ts)" "$*"; }
step() { printf '\n==== %s ====\n' "$*"; }

ok() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '  \033[32mPASS\033[0m %s\n' "$*"
}

bad() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  FAILED_STEPS+=("$*")
  printf '  \033[31mFAIL\033[0m %s\n' "$*"
}

# assert_eq <实际> <期望> <说明>
assert_eq() {
  if [ "$1" = "$2" ]; then ok "$3（=$1）"; else bad "$3（期望 $2，实际 ${1:-<空>}）"; fi
}

# assert_ge <实际> <下限> <说明>
assert_ge() {
  if [ "${1:-0}" -ge "$2" ]; then ok "$3（=$1 ≥ $2）"; else bad "$3（期望 ≥$2，实际 ${1:-0}）"; fi
}

# assert_contains <haystack> <needle> <说明>
assert_contains() {
  case "$1" in
    *"$2"*) ok "$3" ;;
    *) bad "$3（输出里没有 '$2'）" ;;
  esac
}

require_bin() {
  command -v "$1" >/dev/null 2>&1 || { printf '缺少命令：%s\n' "$1" >&2; exit 2; }
}

# api <METHOD> <PATH> [token] [body-file|-] [额外 curl 参数...]
# 输出：响应体；HTTP 码写进 $API_CODE。
api() {
  local method="$1" path="$2" token="${3:-}" body="${4:-}"
  # 只剩额外参数时才能 shift：shift 4 在参数不足 4 个时会失败并把原参数留给 $@，
  # 那些参数会被 curl 当成"更多 URL"，-w 每个 URL 打一次码 → 状态码拼成一串 403000000000。
  if [ "$#" -gt 4 ]; then shift 4; else set --; fi
  local -a args=(-sS -o "$DEMO_LOG_DIR/last-body.json" -w '%{http_code}' -X "$method" "$DSH_BASE_URL$path")
  [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
  args+=(-H 'Content-Type: application/json')
  if [ -n "$body" ]; then
    if [ "$body" = '-' ]; then args+=(--data-binary @-); else args+=(--data-binary "@$body"); fi
  fi
  [ "$#" -gt 0 ] && args+=("$@")
  API_CODE="$(curl "${args[@]}" 2>"$DEMO_LOG_DIR/last-curl.err")"
  # 同时落盘：`api_to` 在子 shell 里跑，父 shell 只能从文件把状态码捡回来
  printf '%s' "$API_CODE" >"$DEMO_LOG_DIR/last-code"
  cat "$DEMO_LOG_DIR/last-body.json"
}

# api_to <变量名> <METHOD> <PATH> [token] [body] [额外 curl 参数...]
# 需要同时拿到"响应体"和"状态码"时用它：`api` 放在 `$( )` 里跑，API_CODE 只存在于子 shell，
# 外面读到的是上一次的旧码——这坑踩过一次（建任务断言 201 读到了上一跳的 200）。
api_to() {
  local __var="$1"
  shift
  local __body
  __body="$(api "$@")"
  printf -v "$__var" '%s' "$__body"
  API_CODE="$(cat "$DEMO_LOG_DIR/last-code" 2>/dev/null)"
}

# json_get <json-string> <点路径>
json_get() {
  python3 - "$1" "$2" <<'PY'
import json, sys
raw, path = sys.argv[1], sys.argv[2]
try:
    cur = json.loads(raw)
except Exception:
    print(""); raise SystemExit(0)
for seg in path.split('.'):
    if isinstance(cur, list):
        try: cur = cur[int(seg)]
        except Exception: print(""); raise SystemExit(0)
    elif isinstance(cur, dict):
        cur = cur.get(seg, "")
    else:
        print(""); raise SystemExit(0)
print(cur if not isinstance(cur, (dict, list)) else json.dumps(cur, ensure_ascii=False))
PY
}

# 用 CLI 时统一带上 base-url 与令牌。
# 函数名**不能叫 `dsh`**：那会和 `$DSH_CLI` 指向的可执行文件同名，
# 一旦 `$DSH_CLI=dsh` 就自我递归（bash 栈溢出 → 命令看起来"失败"）。
dsh_cli() { "$DSH_CLI" "$@" --base-url "$DSH_BASE_URL"; }

summary() {
  local name="$1"
  step "小结：$name"
  printf '  通过 %d 项，失败 %d 项\n' "$PASS_COUNT" "$FAIL_COUNT"
  if [ "$FAIL_COUNT" -gt 0 ]; then
    printf '  失败清单：\n'
    for s in "${FAILED_STEPS[@]}"; do printf '    - %s\n' "$s"; done
    return 1
  fi
  return 0
}
