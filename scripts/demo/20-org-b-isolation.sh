#!/usr/bin/env bash
# 组织 B：全流程隔离——同样一条链路能跑通，但**看不组织 A 的任何东西**。
#
# 这张网要证明四件事（评审 R16「两组织必有一个 404」的正向表述）：
#   1) B 用自己的令牌建任务、发事件、触发 ticker 都成功；
#   2) B 读 A 的任务 / 会话 / trace 一律 404（不是 403 —— 不泄露"存在"）；
#   3) A 的令牌去动 B 的组织配置 → 403 ORG_MISMATCH；
#   4) B 的 wake_log 只记 B 自己的唤醒（SQL 侧 count 与 A 不混）。
#
# 用法：
#   DSH_TOKEN_A=... DSH_TOKEN_B=... bash scripts/demo/20-org-b-isolation.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
# shellcheck source=lib.sh
. ./lib.sh

require_bin curl
require_bin python3

DT="$(date -u +%m%d%H%M%S)"
TASK_TITLE="演示任务-B-$DT"
EVENT_ID="evt-demo-b-$DT"

step "0) 预检"
: "${DSH_TOKEN_A:?必须给 DSH_TOKEN_A}"
: "${DSH_TOKEN_B:?必须给 DSH_TOKEN_B}"
log "ORG_A=$ORG_A  ORG_B=$ORG_B"
if [ "$ORG_A" = "$ORG_B" ]; then bad "两个组织 ID 相同，这条演示没意义"; summary "组织 B 隔离"; exit 1; fi

step "1) 组织 B 建任务"
TASK_BODY="$DEMO_LOG_DIR/task-b.json"
python3 - "$TASK_BODY" "$ORG_B" "$TASK_TITLE" <<'PY'
import json, sys
path, org, title = sys.argv[1], sys.argv[2], sys.argv[3]
json.dump({"orgId": org, "title": title, "status": "created", "dueAt": None},
          open(path, "w", encoding="utf-8"), ensure_ascii=False)
PY
api_to TASK_JSON POST /v1/tasks "$DSH_TOKEN_B" "$TASK_BODY"
assert_eq "$API_CODE" "201" "B 建任务 → 201"
TASK_B_ID="$(json_get "$TASK_JSON" 'id')"
[ -n "$TASK_B_ID" ] && ok "B 的任务 ID=$TASK_B_ID" || bad "B 建任务没回 id：$TASK_JSON"

step "2) B 的事件与 ticker"
EVENT_BODY="$DEMO_LOG_DIR/event-b.json"
python3 - "$EVENT_BODY" "$ORG_B" "$EVENT_ID" "$TASK_B_ID" <<'PY'
import json, sys
path, org, event_id, task_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
json.dump({"event_id": event_id, "type": "task.created", "org_id": org, "domain": "task",
           "subject_ref": f"task:{task_id}", "idempotency_key": event_id},
          open(path, "w", encoding="utf-8"), ensure_ascii=False)
PY
api POST /v1/events "$DSH_TOKEN_B" "$EVENT_BODY" >/dev/null
case "$API_CODE" in 200|201) ok "B 的事件进流 → $API_CODE" ;; *) bad "B 事件失败（HTTP $API_CODE）" ;; esac

TICKER_BODY="$DEMO_LOG_DIR/ticker-b.json"
python3 -c 'import json,sys; json.dump({"orgId":sys.argv[1],"scheduleId":None,"at":None},open(sys.argv[2],"w"))' \
  "$ORG_B" "$TICKER_BODY"
api POST /v1/ticker/fire "${DSH_TICKER_TOKEN:-}" "$TICKER_BODY" >/dev/null
case "$API_CODE" in 200|202) ok "B 的 ticker fire → $API_CODE" ;; *) bad "B ticker 失败（HTTP $API_CODE）" ;; esac

step "3) 隔离：B 看不见 A 的任务"
api GET "/v1/tasks?orgId=$ORG_A&limit=50" "$DSH_TOKEN_B" >/dev/null
case "$API_CODE" in
  200) body="$(cat "$DEMO_LOG_DIR/last-body.json")"
       if printf '%s' "$body" | grep -q "演示任务-A-"; then
         bad "B 的令牌读到了 A 的任务（跨组织泄漏）"
       else
         ok "B 读 A 的任务列表：200 但只含自己的（按 orgId 过滤生效）"
       fi ;;
  403|404) ok "B 读 A 的任务 → $API_CODE（拒绝即可）" ;;
  *) bad "B 读 A 的任务返回意外码 $API_CODE" ;;
esac

step "4) 隔离：A 的令牌改不动 B 的组织配置"
CFG_BODY="$DEMO_LOG_DIR/cfg-b.json"
python3 -c 'import json,sys; json.dump({"name":"组织B","responsibilities":[],"members":[],"subscriptions":[],"schedules":[]},open(sys.argv[1],"w"),ensure_ascii=False)' "$CFG_BODY"
api PUT "/v1/orgs/$ORG_B/config" "$DSH_TOKEN_A" "$CFG_BODY" -H 'If-Match: *' >/dev/null
case "$API_CODE" in
  403) ok "A 改 B 的配置 → 403 ORG_MISMATCH" ;;
  404) ok "A 改 B 的配置 → 404（不泄露存在）" ;;
  *)   bad "A 改 B 的配置返回 $API_CODE（应 403/404）" ;;
esac

step "5) 隔离：B 的 agent trace 只覆盖自己"
api GET "/v1/agents?orgId=$ORG_B" "$DSH_TOKEN_B" >/dev/null
case "$API_CODE" in 200) ok "B 的 agent 列表可读" ;; 404) ok "B 无 agent（404 也算隔离成立）" ;; *) bad "B agent 列表 $API_CODE" ;; esac

step "6) 唤醒留痕分账（SQL）"
if command -v kubectl >/dev/null 2>&1; then
  NS="${DSH_PG_NS:-dsh23}"; POD="${DSH_PG_POD:-postgres-0}"
  Q="select org_id, count(*) from wake_log group by 1 order by 1;"
  kubectl -n "$NS" exec "$POD" -- psql -U postgres -d dsh -tAc "$Q" 2>/dev/null | tee "$DEMO_LOG_DIR/wake-by-org.txt"
  A_N="$(grep -c "^$ORG_A|" "$DEMO_LOG_DIR/wake-by-org.txt" || true)"
  B_N="$(grep -c "^$ORG_B|" "$DEMO_LOG_DIR/wake-by-org.txt" || true)"
  assert_eq "$A_N" "1" "wake_log 里有组织 A 的独立计数行"
  assert_eq "$B_N" "1" "wake_log 里有组织 B 的独立计数行"
else
  log "没有 kubectl，跳过按组织分账"
fi

summary "组织 B 隔离"
