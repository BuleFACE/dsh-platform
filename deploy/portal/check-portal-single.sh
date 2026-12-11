#!/bin/bash
# B33-I04：portal 单副本调度断言。
# 校验三件事：
#   1) deploy/portal/03-portal.yaml 的 replicas 必须为 1；
#   2) deploy/portal/01-config.yaml 必须有 SCHEDULES_SINGLE_PROCESS: "true"；
#   3) 该键不得在 03-portal.yaml 的 env: 块内重复定义（防两处写、防漂移）。
# 仅依赖 bash + grep/awk/sed 一类基础工具；失败输出中文可读原因并非 0 退出；全通过输出一行 OK。
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
CONFIG="$ROOT/deploy/portal/01-config.yaml"
PORTAL="$ROOT/deploy/portal/03-portal.yaml"

fail() { echo "断言失败：$1" >&2; exit 1; }

[ -f "$CONFIG" ] || fail "找不到配置清单：$CONFIG"
[ -f "$PORTAL" ] || fail "找不到 Deployment 清单：$PORTAL"

# 1) replicas 必须为 1
replicas="$(awk '/^[[:space:]]*replicas:[[:space:]]*/{sub(/^[[:space:]]*replicas:[[:space:]]*/,""); gsub(/[[:space:]]/,""); print; exit}' "$PORTAL")"
[ -n "$replicas" ] || fail "03-portal.yaml 未声明 replicas"
[ "$replicas" = "1" ] || fail "03-portal.yaml replicas=${replicas}，单副本调度断言要求 replicas=1；若要多副本须先切 USE_REDIS_STREAMS"

# 2) ConfigMap 必须带单副本断言（非敏感 env 只写这一处）
grep -qE '^[[:space:]]*SCHEDULES_SINGLE_PROCESS:[[:space:]]*"true"[[:space:]]*$' "$CONFIG" \
  || fail "01-config.yaml 缺少 SCHEDULES_SINGLE_PROCESS: \"true\"；调度器会自锁，/api/schedules 写面将永久 503"

# 3) Deployment env: 块内不得重复定义该键
dup="$(awk '
  /^[[:space:]]*env:[[:space:]]*$/ { in_env=1; next }
  in_env && /^[[:space:]]*$/ { next }
  in_env && /^[[:space:]]{1,10}[^[:space:]]/ { in_env=0 }
  in_env && /SCHEDULES_SINGLE_PROCESS/ { print }
' "$PORTAL")"
[ -z "$dup" ] || fail "SCHEDULES_SINGLE_PROCESS 在 03-portal.yaml 的 env: 块内重复定义（${dup}）；该键只允许写在 01-config.yaml"

echo "OK: portal 单副本断言通过（replicas=1，SCHEDULES_SINGLE_PROCESS 仅定义于 01-config.yaml）"
