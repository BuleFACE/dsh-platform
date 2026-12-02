#!/bin/bash
# dsh-rollback.sh — 手工回滚单组件
# 用法：dsh-rollback.sh <platform-core|engine-bridge|portal> [tag]
#   不带 tag：回退到上一个成功 tag（previous.json 台账）；无记录则 kubectl rollout undo。
#   tag 为 v<N>：走 ACR 拉取全链路（复用 dsh-update.sh）。
#   tag 为其他后缀：按 30002 现存镜像直接 set image；也可给完整镜像引用 host:port/repo:tag。
# 纪律：只回滚指定组件；不碰中间件与范围外负载。
set -u

# shellcheck source=/dev/null
source "$HOME/dsh-sync/state.lib.sh"

COMP="${1:-}"; TAG="${2:-}"
comp_info "$COMP" || { echo "USAGE: dsh-rollback.sh <platform-core|engine-bridge|portal> [tag]"; exit 2; }
state_seed_if_missing

# --- 无显式 tag：取上一个成功 tag ---
if [ -z "$TAG" ]; then
  TAG=$(state_get_prev "$COMP")
  if [ -z "$TAG" ]; then
    log "无历史成功 tag 记录，走 kubectl rollout undo deployment/$DEPLOY"
    if ! kubectl -n "$NAMESPACE" rollout undo deployment/"$DEPLOY"; then
      state_record_failure "$COMP" "" "rollout undo command failed"
      exit 5
    fi
    kubectl -n "$NAMESPACE" rollout status deployment/"$DEPLOY" --timeout=180s >/dev/null 2>&1 \
      || { state_record_failure "$COMP" "" "undo 后未就绪"; exit 5; }
    live=$(live_tag "$COMP")
    state_record_success "$COMP" "$live"
    meta_clear "$COMP"
    log "ROLLBACK_UNDO_OK $COMP live=$live"
    exit 0
  fi
  log "ROLLBACK_PREV $COMP -> $TAG"
fi

# --- v<N>：复用 update.sh 全链路（pull/retag/push/set/verify/state）---
if [[ "$TAG" =~ ^v[0-9]+$ ]]; then
  exec "$HOME/dsh-update.sh" "$COMP:$TAG"
fi

# --- 解析目标镜像引用 ---
case "$TAG" in
  */*:*) DST="$TAG" ;;                       # 完整镜像引用
  *)     DST="$REG/$LOCAL_REPO:$TAG" ;;      # 30002 后缀
esac

if ! docker image inspect "$DST" >/dev/null 2>&1; then
  log "IMAGE_NOT_FOUND $DST（本地/30002 无此镜像；未做变更）"
  state_record_failure "$COMP" "$TAG" "image not found locally: $DST"
  exit 3
fi

PREV_IMG=$(kubectl -n "$NAMESPACE" get deployment "$DEPLOY" -o \
  jsonpath="{.spec.template.spec.containers[?(@.name==\"$MAIN_CTR\")].image}")
log "ROLLBACK_START $COMP prev=$PREV_IMG dst=$DST"

case "$COMP" in
  platform-core)
    # shellcheck disable=SC2086
    kubectl -n "$NAMESPACE" set image deployment/"$DEPLOY" \
      "$MAIN_CTR=$DST" ${INIT_CTR:+$INIT_CTR=$DST} ;;
  *)
    kubectl -n "$NAMESPACE" set image deployment/"$DEPLOY" "$MAIN_CTR=$DST" ;;
esac

if ! kubectl -n "$NAMESPACE" rollout status deployment/"$DEPLOY" --timeout=300s; then
  log "ROLLOUT_FAIL；自动 undo"
  kubectl -n "$NAMESPACE" rollout undo deployment/"$DEPLOY" || log "undo 返回非零"
  state_record_failure "$COMP" "$TAG" "rollback rollout status timeout"
  exit 5
fi

if health_check; then
  log "HEALTH30180=200"
else
  log "HEALTH_FAIL；自动 undo"
  kubectl -n "$NAMESPACE" rollout undo deployment/"$DEPLOY" || log "undo 返回非零"
  state_record_failure "$COMP" "$TAG" "rollback portal health not 200 after retries"
  exit 6
fi

state_record_success "$COMP" "$TAG"
meta_clear "$COMP"
log "ROLLBACK_OK $COMP -> $DST"
exit 0
