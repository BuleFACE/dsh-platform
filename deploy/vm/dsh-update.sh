#!/bin/bash
# dsh-update.sh — 单组件增量更新：ACR pull → retag 30002 → set image → rollout → 健康检查
# 用法：dsh-update.sh <组件:tag>   例：dsh-update.sh platform-core:v17
# 26 批增量（在 25 批历史脚本上改，不整体推翻）：
#   * 失败自动 kubectl rollout undo；成功/失败都写 ~/dsh-sync/state.json
#   * 变更前失败（登录/pull/push）现场未动，不 undo，只记失败
#   * 只动本组件业务容器；ark-shim 侧车、mongo/nats 等中间件一律不碰
set -u

# 安装位：脚本在 ~/ 时库在 ~/dsh-sync/；仓内自检时允许同目录
if [ -f "$HOME/dsh-sync/state.lib.sh" ]; then
  # shellcheck source=/dev/null
  source "$HOME/dsh-sync/state.lib.sh"
else
  # shellcheck source=/dev/null
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/state.lib.sh"
fi

SPEC="${1:-}"
[ -n "$SPEC" ] || { echo "USAGE: dsh-update.sh <component:tag>"; exit 2; }
COMP="${SPEC%%:*}"; TAG="${SPEC##*:}"
comp_info "$COMP" || { echo "UNKNOWN_COMPONENT=$COMP"; exit 2; }

# 凭据：仓外 600 文件，只有 ACR_USERNAME / ACR_PASSWORD（无 ACR_REGISTRY，域名用 lib 常量）
# shellcheck source=/dev/null
source "$ACR_ENV_FILE"

state_seed_if_missing

SRC="$ACR/$ACR_NS/$ACR_REPO:$TAG"
DST="$REG/$LOCAL_REPO:$TAG"
PREV_IMG=$(kubectl -n "$NAMESPACE" get deployment "$DEPLOY" -o \
  jsonpath="{.spec.template.spec.containers[?(@.name==\"$MAIN_CTR\")].image}")
log "UPDATE_START $COMP tag=$TAG src=$SRC dst=$DST prev=$PREV_IMG"

# --- 登录 ACR（变更前失败：现场未动，不 undo）---
if ! echo "$ACR_PASSWORD" | docker login --username "$ACR_USERNAME" --password-stdin "$ACR" >/dev/null 2>&1; then
  log "LOGIN_FAIL ACR 不可达或凭据失效；保持现状，不做变更"
  state_record_failure "$COMP" "$TAG" "acr login failed"
  exit 1
fi

# --- pull（变更前失败：不 undo）---
if ! docker pull "$SRC"; then
  log "PULL_FAIL src=$SRC；保持现状"
  state_record_failure "$COMP" "$TAG" "docker pull failed: $SRC"
  exit 3
fi

docker tag "$SRC" "$DST"
if ! docker push "$DST" >/dev/null 2>&1; then
  log "PUSH30002_FAIL dst=$DST；保持现状"
  state_record_failure "$COMP" "$TAG" "push to 30002 failed: $DST"
  exit 4
fi

# --- set image（只动本组件业务容器；init 容器随主容器同 tag，ark-shim 侧车不动）---
case "$COMP" in
  platform-core)
    # shellcheck disable=SC2086
    kubectl -n "$NAMESPACE" set image deployment/"$DEPLOY" \
      "$MAIN_CTR=$DST" ${INIT_CTR:+$INIT_CTR=$DST} ;;
  *)
    kubectl -n "$NAMESPACE" set image deployment/"$DEPLOY" "$MAIN_CTR=$DST" ;;
esac

undo_and_exit() {
  local reason=$1 code=$2
  log "ROLLOUT_FAIL reason=$reason；执行自动 rollout undo"
  kubectl -n "$NAMESPACE" rollout undo deployment/"$DEPLOY" || log "undo 命令返回非零"
  kubectl -n "$NAMESPACE" rollout status deployment/"$DEPLOY" --timeout=180s >/dev/null 2>&1 \
    || log "undo 后 rollout status 未在超时内就绪"
  state_record_failure "$COMP" "$TAG" "$reason"
  exit "$code"
}

if ! kubectl -n "$NAMESPACE" rollout status deployment/"$DEPLOY" --timeout=300s; then
  undo_and_exit "rollout status timeout" 5
fi

if health_check; then
  log "HEALTH30180=200"
else
  undo_and_exit "portal health not 200 after retries" 6
fi

state_record_success "$COMP" "$TAG"
log "UPDATE_OK $COMP:$TAG -> $DST"
exit 0
