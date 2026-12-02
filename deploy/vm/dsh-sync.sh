#!/bin/bash
# dsh-sync.sh — 26 批定时同步器主脚本（systemd timer 每 2 分钟触发）
# 流程：flock 防重入 → 逐组件解析目标 tag → 同 tag 跳过（幂等，不重启 Pod）
#       → 新 tag 调 dsh-update.sh → 失败由 update.sh 自动 undo 并回退 pinned。
# 边界：ACR 不可达 / 凭据失效时保持现状，不误判升级失败、不 undo、不重启任何 Pod。
set -u

# shellcheck source=/dev/null
source "$HOME/dsh-sync/state.lib.sh"

# --- 重入锁：timer 抖动或手工并发时，第二个实例直接退出 ---
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "另一个同步实例持有锁，本次跳过"
  exit 0
fi

state_seed_if_missing

# 命令行强制覆盖：dsh-sync.sh platform-core:v17 portal:v3（仅演练/应急用）
declare -A CLI_OVERRIDE=()
for a in "$@"; do
  case "$a" in
    *:*) CLI_OVERRIDE["${a%%:*}"]="${a##*:}" ;;
    *=*) CLI_OVERRIDE["${a%%=*}"]="${a##*=}" ;;
  esac
done

OVERALL=ok
for comp in $COMPONENTS; do
  comp_info "$comp" || continue
  current=$(state_get_pinned "$comp")

  if [ -n "${CLI_OVERRIDE[$comp]:-}" ]; then
    target="${CLI_OVERRIDE[$comp]}"
    src=cli
  else
    target=$(target_for "$comp")
    rc=$?
    if [ "$rc" -ne 0 ]; then
      log "DISCOVERY_FAIL $comp rc=$rc（ACR 不可达/凭据失效/无 vN tag）；保持现网，不升级、不 undo"
      continue
    fi
    if [ "$target" = "HOLD" ]; then
      log "HELD $comp（targets.env=hold），保持现网"
      continue
    fi
    src=discover
  fi

  if [ "$target" = "$current" ]; then
    log "SKIP_IDEMPOTENT $comp pinned=$current target=$target（同 tag，不重启 Pod）"
    continue
  fi

  log "SYNC $comp: pinned=$current -> target=$target ($src)"
  if "$HOME/dsh-update.sh" "$comp:$target"; then
    log "SYNC_OK $comp:$target"
  else
    rc=$?
    log "SYNC_FAIL $comp:$target rc=$rc（已由 update.sh undo 并回退 pinned）"
    OVERALL=failed
  fi
done

state_touch
log "SYNC_ROUND_DONE overall=$OVERALL"
# 进程退出码恒 0：单组件失败已落 state.json(lastResult=failed)，避免 oneshot 单元反复失败刷屏；
# 告警/巡检以 state.json 与 journal 为准。
exit 0
