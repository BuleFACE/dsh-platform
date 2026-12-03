#!/bin/bash
# dsh-sync.sh — 26 批定时同步器主脚本（systemd timer 每 2 分钟触发）
# 流程：flock 防重入 → 逐组件解析目标 tag → 防回退闸 → 同 tag 跳过（幂等，不重启 Pod）
#       → 新 tag 调 dsh-update.sh → 失败由 update.sh 自动 undo 并回退 pinned。
# B27-I04 目标解析顺序：CLI 覆盖 → targets.env 刹车/钉住（hold 优先）→ 发布清单
#       （latest.yaml，整体收敛）→ ACR 自动发现（仅清单缺失或 DSH_SYNC_USE_MANIFEST=0 时回落）。
#       清单存在时禁止回落发现；hold 不得被清单覆盖。
# 边界：ACR 不可达 / 凭据失效时保持现状，不误判升级失败、不 undo、不重启任何 Pod。
# B28-S00：镜像下发源从「ACR pull → push 30002」改为 ACR 直连（IMAGE_REG=$ACR/$ACR_NS），
#       Harbor 已下线；registry host 可用 targets.env 的 IMAGE_REG_HOST/IMAGE_REG_NS 覆盖。
set -u

# shellcheck source=/dev/null
source "$HOME/dsh-sync/state.lib.sh"
apply_registry_overrides

# 凭据：仓外 600 文件（ACR_USERNAME / ACR_PASSWORD）
# shellcheck source=/dev/null
source "$ACR_ENV_FILE"

# --- 重入锁：timer 抖动或手工并发时，第二个实例直接退出 ---
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "另一个同步实例持有锁，本次跳过"
  exit 0
fi

state_seed_if_missing

# 命令行强制覆盖：dsh-sync.sh platform-core:v1 portal:v1（仅演练/应急用）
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
  target=""; src=""; disc_created=""

  if [ -n "${CLI_OVERRIDE[$comp]:-}" ]; then
    target="${CLI_OVERRIDE[$comp]}"
    src=cli
  fi

  # 回滚后短期抑制：非 CLI 触发且抑制未过期 → 本轮不自动升级（CLI 应急覆盖不受限）
  until=$(suppress_active "$comp")
  if [ -n "$until" ] && [ "$src" != "cli" ]; then
    log "SUPPRESSED $comp 回滚后抑制至 $(date -Is -d "@$until")，本轮不自动升级"
    continue
  fi

  # targets.env 刹车/钉住（B27-I04 裁决 04 §2：刹车优先于发车）：hold 回答"现在允不允许升"，
  # 必须先于清单"该升到什么"判定；清单不得覆盖运维 hold，也不得撤销 dsh-rollback.sh 设的 hold。
  if [ -z "$target" ] && [ -f "$TARGETS_ENV" ]; then
    v=$(sed -n "s/^${comp}=//p" "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
    if [ -n "$v" ]; then
      if [ "$v" = "hold" ]; then
        log "HELD $comp（targets.env=hold），保持现网"
        continue
      fi
      target="$v"; src=env
    fi
  fi

  # 发布清单门（B27-I04）：仅在 targets.env 未给目标时生效；清单存在且未被
  # DSH_SYNC_USE_MANIFEST=0 关闭时，只读清单内 tag；清单条目缺失/空 → 该组件本轮跳过，
  # 不回落自动发现、不用空 DEPLOY 下发。
  if [ -z "$target" ] && [ "${DSH_SYNC_USE_MANIFEST:-1}" != "0" ] && [ -f "$MANIFEST_FILE" ]; then
    if mtag=$(manifest_get_tag "$comp") && [ -n "$mtag" ]; then
      target="$mtag"
      src=manifest
      log "MANIFEST $comp pinned=$current -> target=$mtag（发布清单整体收敛，batch=$(manifest_batch)）"
    else
      log "MANIFEST_MISSING $comp 清单条目缺失；本轮不自动变更（不回落发现）"
      continue
    fi
  fi

  if [ -z "$target" ]; then
    # ACR 自动发现（兜底路径：仅清单缺失或 DSH_SYNC_USE_MANIFEST=0 时到达）：
    # 按 config blob created 降序（不按 tag 序号）
    disc_out=$(acr_discover "$ACR_REPO"); rc=$?
    read -r disc_tag disc_created <<< "$disc_out"
    if [ "$rc" -ne 0 ]; then
      log "DISCOVERY_FAIL $comp rc=$rc（ACR 不可达/凭据失效/无可用 tag）；保持现网，不升级、不 undo"
      continue
    fi
    target="$disc_tag"; src=discover

    # 防回退闸：候选 created 不晚于现网 pinned 的 created，跳过，不 set image、不 undo
    cur_created=$(meta_get_created "$comp")
    if [ -n "$cur_created" ] && ! [[ "$disc_created" > "$cur_created" ]]; then
      log "DOWNGRADE_GUARD $comp candidate=$target created=$disc_created <= pinned created=$cur_created；跳过"
      continue
    fi
  fi

  if [ "$target" = "$current" ]; then
    log "SKIP_IDEMPOTENT $comp pinned=$current target=$target（同 tag，不重启 Pod）"
    continue
  fi

  log "SYNC $comp: pinned=$current -> target=$target ($src)"
  if "$HOME/dsh-update.sh" "$comp:$target"; then
    log "SYNC_OK $comp:$target"
    # 建档防回退基线：发现路径自带 created；显式 tag 路径回查 ACR 取 created
    crec="$disc_created"
    if [ -z "$crec" ]; then
      tok=$(acr_token "$ACR_REPO") && crec=$(acr_tag_created "$ACR_REPO" "$target" "$tok" 2>/dev/null) || crec=""
    fi
    meta_set "$comp" "$target" "$crec"
    suppress_clear "$comp"
  else
    rc=$?
    log "SYNC_FAIL $comp:$target rc=$rc（已由 update.sh undo 并回退 pinned）"
    meta_clear "$comp"
    OVERALL=failed
  fi
done

state_touch
log "SYNC_ROUND_DONE overall=$OVERALL"
# 进程退出码恒 0：单组件失败已落 state.json(lastResult=failed)，避免 oneshot 单元反复失败刷屏；
# 告警/巡检以 state.json 与 journal 为准。
exit 0
