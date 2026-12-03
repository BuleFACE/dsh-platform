#!/bin/bash
# health.lib.sh — B27-I05 组件健康判定库（只读巡检，不做任何变更）
# 被 dsh-sync.sh / dsh-update.sh / 巡检脚本 source；接线由 B27-I04 负责。
# 边界：
#   * 只判定 dsh23 三个业务 Deployment（platform-core / engine-bridge / portal）；
#     不碰 mongo / nats / postgres / minio 等中间件，也不碰范围外负载。
#   * 只读：本库不调用 set image / rollout undo / delete / scale 等任何变更命令。
#   * 不覆盖 state.lib.sh 既有 health_check()（仅探 portal 30180）；本库使用独立
#     函数名 health_of，避免与后续接线行为撞车。
# 判定三道闸（缺一不可）：
#   1) Deployment 可用副本就绪（ready/available 达到期望 replicas）；
#   2) 主容器镜像 tag 与 state.pinned 期望一致（无 pinned 台账时以现网自身为基线，不判错）；
#   3) 组件自身可探端点返回 200（core/bridge 各自 /healthz，portal 复用 $PORTAL_HEALTH_URL）。

set -u

# ---- 定位并 source state.lib.sh（复用 comp_info / state_get_pinned / 常量，只读）----
__dsh_health_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${DSH_STATE_LIB:-}" ] && [ -f "$DSH_STATE_LIB" ]; then
  # shellcheck source=/dev/null
  source "$DSH_STATE_LIB"
elif [ -f "$HOME/dsh-sync/state.lib.sh" ]; then
  # shellcheck source=/dev/null
  source "$HOME/dsh-sync/state.lib.sh"
elif [ -f "$__dsh_health_dir/state.lib.sh" ]; then
  # shellcheck source=/dev/null
  source "$__dsh_health_dir/state.lib.sh"
elif [ -f "$__dsh_health_dir/../state.lib.sh" ]; then
  # shellcheck source=/dev/null
  source "$__dsh_health_dir/../state.lib.sh"
fi

# 各组件 Service 端口 / 探活路径（与 deploy/k8s 清单探针一致）：
#   platform-core  → Service platform-core:3100/healthz
#   engine-bridge  → Service engine-bridge:8100/healthz
#   portal         → NodePort 30180/health（既有 $PORTAL_HEALTH_URL）
# 应急排查可用 HEALTH_URL_<comp> 环境变量整条覆盖端点。

# health__svc_url <svc> <port> <path>：取 Service ClusterIP 拼 http URL
health__svc_url() {
  local svc=$1 port=$2 path=$3 ip
  ip=$(kubectl -n "$NAMESPACE" get svc "$svc" -o jsonpath='{.spec.clusterIP}' 2>/dev/null) || return 1
  [ -n "$ip" ] || return 1
  echo "http://$ip:$port$path"
}

# health_endpoint <comp>：输出该组件探活 URL；未知组件返回 2
# 应急排查可用 HEALTH_URL_PLATFORM_CORE / HEALTH_URL_ENGINE_BRIDGE / HEALTH_URL_PORTAL 整条覆盖。
health_endpoint() {
  local comp=$1
  comp_info "$comp" || return 2
  case "$comp" in
    platform-core)
      [ -n "${HEALTH_URL_PLATFORM_CORE:-}" ] && { echo "$HEALTH_URL_PLATFORM_CORE"; return 0; }
      health__svc_url "$DEPLOY" 3100 /healthz ;;
    engine-bridge)
      [ -n "${HEALTH_URL_ENGINE_BRIDGE:-}" ] && { echo "$HEALTH_URL_ENGINE_BRIDGE"; return 0; }
      health__svc_url "$DEPLOY" 8100 /healthz ;;
    portal)
      [ -n "${HEALTH_URL_PORTAL:-}" ] && { echo "$HEALTH_URL_PORTAL"; return 0; }
      echo "${PORTAL_HEALTH_URL:-http://127.0.0.1:30180/health}" ;;
  esac
}

# health__deploy_status <comp>：输出 "replicas ready available"；取不到返回非 0
health__deploy_status() {
  local comp=$1 out
  comp_info "$comp" || return 2
  out=$(kubectl -n "$NAMESPACE" get deployment "$DEPLOY" -o \
    jsonpath='{.status.replicas} {.status.readyReplicas} {.status.availableReplicas}' 2>/dev/null) || return 3
  echo "$out"
}

# health__main_image <comp>：输出主容器镜像引用；取不到返回非 0
health__main_image() {
  local comp=$1 img
  comp_info "$comp" || return 2
  img=$(kubectl -n "$NAMESPACE" get deployment "$DEPLOY" -o \
    jsonpath="{.spec.template.spec.containers[?(@.name==\"$MAIN_CTR\")].image}" 2>/dev/null) || return 3
  echo "$img"
}

# health__probe <comp>：探活端点，200 返回 0；否则输出最后一次 http code 并返回 5
# 重试参数可注入：HEALTH_RETRIES（默认 3）、HEALTH_RETRY_INTERVAL（默认 2s）、
# HEALTH_PROBE_TIMEOUT（默认 10s/次）。
health__probe() {
  local comp=$1 url code i
  local retries="${HEALTH_RETRIES:-3}"
  local interval="${HEALTH_RETRY_INTERVAL:-2}"
  local timeout="${HEALTH_PROBE_TIMEOUT:-10}"
  url=$(health_endpoint "$comp") || return 5
  for i in $(seq 1 "$retries"); do
    code=$(curl -s -o /dev/null -m "$timeout" -w '%{http_code}' "$url" 2>/dev/null) || code=000
    if [ "$code" = "200" ]; then
      echo 200
      return 0
    fi
    [ "$i" -lt "$retries" ] && sleep "$interval"
  done
  echo "$code"
  return 5
}

# health_of <comp>：健康判定主入口。
# 返回码：0=健康；2=未知组件；3=副本未就绪/状态取不到；4=镜像 tag 与期望不符；5=端点探活失败。
health_of() {
  local comp=${1:-}
  comp_info "$comp" || { echo "UNKNOWN_COMPONENT=$comp" >&2; return 2; }

  # 闸 1：Deployment 可用副本就绪
  local status replicas ready available
  status=$(health__deploy_status "$comp") || { echo "HEALTH_FAIL $comp Deployment 状态取不到" >&2; return 3; }
  read -r replicas ready available <<< "$status"
  replicas="${replicas:-0}"; ready="${ready:-0}"; available="${available:-0}"
  if [ "$replicas" -lt 1 ] || [ "$ready" -lt "$replicas" ] || [ "$available" -lt 1 ]; then
    echo "HEALTH_FAIL $comp 未就绪 replicas=$replicas ready=$ready available=$available" >&2
    return 3
  fi

  # 闸 2：主容器镜像 tag 与 state.pinned 期望一致
  local img live pinned
  img=$(health__main_image "$comp") || { echo "HEALTH_FAIL $comp 主容器镜像取不到" >&2; return 3; }
  live="${img##*:}"
  pinned=$(state_get_pinned "$comp")
  if [ -n "$pinned" ] && [ "$live" != "$pinned" ]; then
    echo "HEALTH_FAIL $comp tag 不符 live=$live pinned=$pinned" >&2
    return 4
  fi

  # 闸 3：组件自身端点探活 200
  local pcode
  pcode=$(health__probe "$comp") || { echo "HEALTH_FAIL $comp 端点探活失败 code=$pcode" >&2; return 5; }
  echo "HEALTH_OK $comp replicas=$replicas/$replicas tag=$live endpoint=$pcode"
  return 0
}

# 直接执行：bash health.lib.sh <comp>
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  health_of "${1:-}"
  exit $?
fi
