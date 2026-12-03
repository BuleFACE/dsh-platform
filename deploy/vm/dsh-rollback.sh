#!/bin/bash
# dsh-rollback.sh — 手工回滚单组件，并收敛期望态（避免 timer 下一轮又拉走）
# 用法：dsh-rollback.sh <platform-core|engine-bridge|portal> [tag]
#   不带 tag：回退到上一成功 tag（previous.json）；无记录则 kubectl rollout undo。
#   tag 为 v<N>：走 ACR 拉取全链路（复用 dsh-update.sh）；期望态钉到该 vN。
#   tag 为完整镜像引用：按该引用直接 set image；期望态置 hold。
# B28-S00：回退目标一律落在 ACR（$ACR/$ACR_NS/<ACR_REPO>:<tag>），不再指回 Harbor(30002)；
#   下发前用 acr_tag_exists 预检 tag 是否真实存在，不存在则一分不动。
# 收敛口径：
#   * 回滚成功后同步写 targets.env（显式 vN 钉 vN，其余一律 hold），不再保留旧期望态；
#   * 写 10 分钟短期抑制（suppress.json），避免 timer 与人工操作在同一分钟内打架；
#   * state.json 落 ROLLBACK_HELD / ROLLBACK_PINNED 标记，journal 留痕。
# 纪律：只回滚指定组件；不碰中间件与范围外负载。
set -u

# shellcheck source=/dev/null
source "$HOME/dsh-sync/state.lib.sh"
apply_registry_overrides

COMP="${1:-}"; TAG="${2:-}"
comp_info "$COMP" || { echo "USAGE: dsh-rollback.sh <platform-core|engine-bridge|portal> [tag]"; exit 2; }
state_seed_if_missing

# 回滚成功后的期望态收敛：desired = hold | vN
converge_after_rollback() {
  local comp=$1 tag=$2 desired=$3
  meta_clear "$comp"
  targets_set "$comp" "$desired"
  suppress_set "$comp" 10
  if [ "$desired" = "hold" ]; then
    state_mark_rollback "$comp" "$tag" held
    log "ROLLBACK_HELD $comp -> $tag（targets.env=hold；10 分钟内抑制自动升级）"
  else
    state_mark_rollback "$comp" "$tag" pinned
    log "ROLLBACK_PINNED $comp -> $tag（targets.env=$desired；10 分钟内抑制自动升级）"
  fi
}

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
    converge_after_rollback "$COMP" "$live" hold
    exit 0
  fi
  log "ROLLBACK_PREV $COMP -> $TAG"
fi

# --- v<N>：复用 update.sh 全链路（pull/retag/push/set/verify/state），成功后钉到该 vN ---
if [[ "$TAG" =~ ^v[0-9]+$ ]]; then
  if "$HOME/dsh-update.sh" "$COMP:$TAG"; then
    converge_after_rollback "$COMP" "$TAG" "$TAG"
    exit 0
  else
    rc=$?
    log "ROLLBACK_VN_FAIL $COMP:$TAG rc=$rc（update.sh 已 undo 并回退 pinned）"
    exit "$rc"
  fi
fi

# --- 解析目标镜像引用（B28：默认落到 ACR 上的同名 tag）---
case "$TAG" in
  */*:*) DST="$TAG" ;;                       # 完整镜像引用
  *)     DST=$(image_ref "$TAG") || { log "REF_BUILD_FAIL $COMP:$TAG"; exit 2; } ;;
esac

# 非完整引用：先确认 ACR 上真有这个 tag，避免把不存在的引用写进 Deployment
case "$TAG" in
  */*:*) : ;;
  *)
    source "$ACR_ENV_FILE"
    if ! acr_tag_exists "$ACR_REPO" "$TAG"; then
      log "IMAGE_NOT_FOUND_ACR $DST（ACR 无此 tag 或凭据失效；未做变更）"
      state_record_failure "$COMP" "$TAG" "acr tag not found: $ACR_NS/$ACR_REPO:$TAG"
      exit 3
    fi ;;
esac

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
converge_after_rollback "$COMP" "$TAG" hold
exit 0
