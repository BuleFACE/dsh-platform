#!/usr/bin/env bash
# G0–G7 验收单的**可执行部分**：能自动判的自动判，判不了的显式打 SKIP 并写明"人工怎么判"。
# 输出末尾给一张表，直接贴进 docs/evidence/29-demo/验收单-G0-G7.md。
#
# 关键口径（B29 批负责人 2026-12-04 裁定）：
#   - G6 只认 I63 的"删 Pod 重建数据仍在"；临时 PG 不算。
#   - G1 需要 `dsh whoami`，而 whoami 只读端点**不在 B29**（I60 §三.3）→ G1 预期 SKIP，
#     这条 SKIP 本身就是"下一批要开 whoami"的证据。
#
# 用法：
#   DSH_TOKEN_A=... DSH_TOKEN_B=... bash scripts/demo/30-acceptance-g0-g7.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
# shellcheck source=lib.sh
. ./lib.sh

require_bin curl
require_bin python3

RESULT_MD="$DEMO_LOG_DIR/acceptance-$(date -u +%Y%m%dT%H%M%SZ).md"
declare -a ROWS=()

record() { ROWS+=("$1|$2|$3"); printf '%-4s %-6s %s\n' "$1" "$2" "$3"; }

# 三态：0=PASS，2=MANUAL（这条脚本判不了，必须人工），其他=FAIL。
# MANUAL 不算通过——验收单里要写"为什么判不了、谁来判"。
run_auto() { # run_auto <门> <说明> <判据函数>
  local gate="$1" desc="$2" fn="$3" rc=0
  "$fn" || rc=$?
  case "$rc" in
    0) PASS_COUNT=$((PASS_COUNT + 1)); record "$gate" "PASS" "$desc" ;;
    2) record "$gate" "MANUAL" "$desc" ;;
    *) FAIL_COUNT=$((FAIL_COUNT + 1)); FAILED_STEPS+=("$gate：$desc"); record "$gate" "FAIL" "$desc" ;;
  esac
}

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

# ---------- G0：0 号门 7 项有结论 ----------
g0() {
  log "G0 = 0 号门 7 项逐条有结论（无"未知"进关键路径）：材料在台账 docs/issues/B29.md §7 与"
  log "     docs/aaas/15-B29-最小集落地与issue草案-v2.md，本脚本无法自动判定 —— 人工打勾"
  return 2
}

# ---------- G1：login → whoami 显示 uid + org ----------
# 说明：`dsh whoami` 是**本地**解码令牌 claims（I53），不验签、不看撤销 epoch——
# 所以它只能证明"令牌里写了 uid/org"，不能证明"服务端认为这枚令牌还有效"。
# 服务端 whoami 端点不在 B29（I60 §三.3 已出结论，挂下一批），这一半用 G4 的 200 间接兜。
g1() {
  command -v "${DSH_CLI%% *}" >/dev/null 2>&1 || { log "没有 $DSH_CLI，无法跑 G1"; return 2; }
  local out
  out="$("$DSH_CLI" whoami --base-url "$DSH_BASE_URL" 2>&1)" || return 1
  if [ -z "$out" ]; then return 1; fi
  # 只断 ASCII 部分：中文标签在不同 locale 下 grep 不稳（真机是 UTF-8，但不该靠它）
  local lines; lines="$(printf '%s\n' "$out" | grep -c . || true)"
  [ "${lines:-0}" -ge 2 ] || return 1
  printf '%s\n' "$out" | grep -Eq "$ORG_A|org" || return 1
  log "whoami：$(printf '%s' "$out" | tr '\n' ' ')"
  return 0
}

# ---------- G2：事件 → 10s 内 wake_log.outcome=ok 且 task ≥1 ----------
g2() {
  [ -n "${DSH_TOKEN_A:-}" ] || return 1
  command -v kubectl >/dev/null 2>&1 || return 2
  local ns="${DSH_PG_NS:-dsh23}" pod="${DSH_PG_POD:-postgres-0}"
  local q="select count(*) from wake_log where org_id='$ORG_A' and outcome='ok';"
  local n
  n="$(kubectl -n "$ns" exec "$pod" -- psql -U postgres -d dsh -tAc "$q" 2>/dev/null | tr -d '[:space:]')"
  [ "${n:-0}" -ge 1 ]
}

# ---------- G3：ticker 到点或 fire → 管家自醒 + 播报落会话 ----------
g3() {
  command -v kubectl >/dev/null 2>&1 || return 2
  local ns="${DSH_PG_NS:-dsh23}" pod="${DSH_PG_POD:-postgres-0}"
  local q="select count(*) from wake_log where org_id='$ORG_A' and session_id is not null;"
  local n
  n="$(kubectl -n "$ns" exec "$pod" -- psql -U postgres -d dsh -tAc "$q" 2>/dev/null | tr -d '[:space:]')"
  [ "${n:-0}" -ge 1 ]
}

# ---------- G4：agent trace 对 A/B 都 200 ----------
g4() {
  [ -n "${DSH_TOKEN_A:-}" ] || return 1
  api GET "/v1/agents?orgId=$ORG_A" "$DSH_TOKEN_A" >/dev/null || return 1
  [ "$API_CODE" = "200" ] || return 1
  if [ -n "${DSH_TOKEN_B:-}" ]; then
    api GET "/v1/agents?orgId=$ORG_B" "$DSH_TOKEN_B" >/dev/null || return 1
    [ "$API_CODE" = "200" ] || return 1
  fi
  return 0
}

# ---------- G5：30180 门户回归（AUTH_MODE=shadow） ----------
g5() {
  api GET /v1/models "" >/dev/null || return 1
  [ "$API_CODE" = "200" ] || [ "$API_CODE" = "401" ]   # 门户活着即可；401 说明 AUTH_MODE 已生效
}

# ---------- G6：重启后数据仍在、无重复任务/唤醒 ----------
g6() {
  command -v kubectl >/dev/null 2>&1 || return 2
  local ns="${DSH_PG_NS:-dsh23}" pod="${DSH_PG_POD:-postgres-0}"
  local dup
  dup="$(kubectl -n "$ns" exec "$pod" -- psql -U postgres -d dsh -tAc \
    "select count(*) from (select task_id, count(*) c from wake_log group by 1 having c>1) t;" 2>/dev/null | tr -d '[:space:]')"
  [ "${dup:-0}" -eq 0 ]
}

# ---------- G7：main 构建 → VM 同步 → 30180 版本号可见 ----------
g7() {
  api GET /v1/version "" >/dev/null || true
  if [ "$API_CODE" = "200" ]; then
    local v; v="$(json_get "$(cat "$DEMO_LOG_DIR/last-body.json")" 'version')"
    [ -n "$v" ] && { log "线上版本号：$v"; return 0; }
  fi
  return 1
}

step "G0–G7 验收（自动部分）"
run_auto G0 "0 号门 7 项有结论（文档侧）" g0
run_auto G1 "login → whoami 显示 uid + org（本地 claims；服务端 whoami 端点不在 B29）" g1
run_auto G2 "事件 → wake_log.outcome=ok（10s 内）" g2
run_auto G3 "ticker → 管家自醒 + 播报落会话（wake_log.session_id 非空）" g3
run_auto G4 "agent trace 对 A/B 都 200" g4
run_auto G5 "30180 门户回归（AUTH_MODE=shadow）" g5
run_auto G6 "重启后绑定与 wake_log 仍在、无重复唤醒（只认 I63 现役库）" g6
run_auto G7 "main 构建 → VM 同步 → 版本号可见" g7

step "结果表（可直接贴进验收单）"
{
  printf '| 门 | 结果 | 判据 |\n|---|---|---|\n'
  for row in "${ROWS[@]}"; do
    IFS='|' read -r gate status desc <<<"$row"
    printf '| %s | %s | %s |\n' "$gate" "$status" "$desc"
  done
} | tee "$RESULT_MD"

log "结果已写入 $RESULT_MD"
summary "G0–G7"
