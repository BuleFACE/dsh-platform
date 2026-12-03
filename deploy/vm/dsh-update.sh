#!/bin/bash
# dsh-update.sh — 单组件增量更新（B28-S00：ACR 直连下发）
# 用法：dsh-update.sh <组件:tag>   例：dsh-update.sh platform-core:v17
# B28-S00 变更（在 26 批脚本上做增量，不整体推翻）：
#   * 取消「ACR pull → retag → push 30002 → set image」中转，改为直接 set image 到
#     $ACR/$ACR_NS/<ACR_REPO>:<tag>，由 kubelet 从 ACR 拉取（registries.yaml 已配 host auth）。
#     Harbor(30002) 在 B28 下线，脚本不再依赖 docker 命令行与本地镜像缓存。
#   * 变更前增加 ACR tag 预检（acr_tag_exists）：tag 不在 ACR 或鉴权失败时现场一分不动，
#     避免把不存在的 tag 写进 Deployment。
#   * 失败自动 kubectl rollout undo；成功/失败都写 ~/dsh-sync/state.json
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
apply_registry_overrides

SPEC="${1:-}"
[ -n "$SPEC" ] || { echo "USAGE: dsh-update.sh <component:tag>"; exit 2; }
COMP="${SPEC%%:*}"; TAG="${SPEC##*:}"
comp_info "$COMP" || { echo "UNKNOWN_COMPONENT=$COMP"; exit 2; }

# 凭据：仓外 600 文件，只有 ACR_USERNAME / ACR_PASSWORD（无 ACR_REGISTRY，域名用 lib 常量）
# shellcheck source=/dev/null
source "$ACR_ENV_FILE"

state_seed_if_missing

REF=$(image_ref "$TAG") || { log "REF_BUILD_FAIL $COMP:$TAG"; exit 2; }
PREV_IMG=$(kubectl -n "$NAMESPACE" get deployment "$DEPLOY" -o \
  jsonpath="{.spec.template.spec.containers[?(@.name==\"$MAIN_CTR\")].image}")
log "UPDATE_START $COMP tag=$TAG ref=$REF prev=$PREV_IMG"

# --- 预检（变更前失败：现场未动，不 undo）---
acr_tag_exists "$ACR_REPO" "$TAG"
rc=$?
if [ "$rc" -ne 0 ]; then
  case "$rc" in
    4) reason="acr tag not found: $ACR_NS/$ACR_REPO:$TAG" ;;
    3) reason="acr auth failed (check $ACR_ENV_FILE)" ;;
    *) reason="acr unreachable: $ACR" ;;
  esac
  log "PRECHECK_FAIL $reason；保持现状，不做变更"
  state_record_failure "$COMP" "$TAG" "$reason"
  exit 3
fi

# --- set image（只动本组件业务容器；init 容器随主容器同 tag，ark-shim 侧车不动）---
case "$COMP" in
  platform-core)
    # shellcheck disable=SC2086
    kubectl -n "$NAMESPACE" set image deployment/"$DEPLOY" \
      "$MAIN_CTR=$REF" ${INIT_CTR:+$INIT_CTR=$REF} ;;
  *)
    kubectl -n "$NAMESPACE" set image deployment/"$DEPLOY" "$MAIN_CTR=$REF" ;;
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
log "UPDATE_OK $COMP:$TAG -> $REF"
exit 0
