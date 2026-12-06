#!/usr/bin/env bash
# 组织 A 主流程：建任务 → 事件进流 → ticker 触发 → 管家唤醒 → C7 留痕。
#
# 前置（缺一不可，脚本会先自检）：
#   1) platform-core 已起，且 identity/org/butler/events 四面都打开（见 B29-I60 §三.2：
#      04-platform-core.yaml 必须把那 9 个 secretKeyRef 挂上，否则四面等于没开）
#   2) 组织 A 的预设已发布（`dsh preset push --publish`），管家会话可被唤醒
#   3) dsh23 的 postgres 里 `task` / `wake_log` / `session_binding` 三张表就绪
#
# 用法：
#   DSH_TOKEN_A=<org-a 令牌> bash scripts/demo/10-org-a-flow.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
# shellcheck source=lib.sh
. ./lib.sh

require_bin curl
require_bin python3

DT="$(date -u +%m%d%H%M%S)"
TASK_TITLE="演示任务-A-$DT"
EVENT_ID="evt-demo-a-$DT"

step "0) 预检"
: "${DSH_TOKEN_A:?必须给 DSH_TOKEN_A（组织 A 的 /v1/orgs 令牌）}"
log "BASE_URL=$DSH_BASE_URL  ORG_A=$ORG_A  任务=$TASK_TITLE"

api GET /v1/health >/dev/null
assert_eq "$API_CODE" "200" "platform-core 健康检查"

# 组织 A 的配置可读 = org 面活着
api GET "/v1/orgs/$ORG_A/config" "$DSH_TOKEN_A" >/dev/null
case "$API_CODE" in
  200) ok "组织 A 配置可读（org 面已装配）" ;;
  403) bad "组织 A 配置 403 ORG_MISMATCH——组织 A 还没写配置，先跑 30-acceptance 的 G0 初始化" ;;
  *)   bad "组织 A 配置读失败（HTTP $API_CODE）" ;;
esac

step "1) 组织 A 建任务"
TASK_BODY="$DEMO_LOG_DIR/task-a.json"
python3 - "$TASK_BODY" "$ORG_A" "$TASK_TITLE" <<'PY'
import json, sys
path, org, title = sys.argv[1], sys.argv[2], sys.argv[3]
json.dump({"orgId": org, "title": title, "status": "created", "dueAt": None},
          open(path, "w", encoding="utf-8"), ensure_ascii=False)
PY
api_to TASK_JSON POST /v1/tasks "$DSH_TOKEN_A" "$TASK_BODY"
assert_eq "$API_CODE" "201" "创建任务 → 201"
TASK_ID="$(json_get "$TASK_JSON" 'id')"
if [ -n "$TASK_ID" ]; then ok "任务 ID=$TASK_ID"; else bad "响应里没有 id：$TASK_JSON"; fi

api GET "/v1/tasks?orgId=$ORG_A&limit=50" "$DSH_TOKEN_A" >/dev/null
case "$API_CODE" in
  200) LsOut="$(cat "$DEMO_LOG_DIR/last-body.json")"; assert_contains "$LsOut" "$TASK_TITLE" "任务列表里有刚建的任务" ;;
  *)   bad "任务列表读失败（HTTP $API_CODE）" ;;
esac

step "2) 事件进流（POST /v1/events）"
EVENT_BODY="$DEMO_LOG_DIR/event-a.json"
python3 - "$EVENT_BODY" "$ORG_A" "$EVENT_ID" "$TASK_ID" <<'PY'
import json, sys
path, org, event_id, task_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
# body 逐字六键（契约 §3.2-B4）；**不给 principal / occurred_at**：
# 主体由令牌决定（给了但与令牌不一致直接 403 FORBIDDEN_POLICY），发生时间由服务端补。
json.dump({
    "event_id": event_id,
    "type": "task.created",
    "org_id": org,
    "domain": "task",
    "subject_ref": f"task:{task_id}",
    "idempotency_key": event_id,
}, open(path, "w", encoding="utf-8"), ensure_ascii=False)
PY
api POST /v1/events "$DSH_TOKEN_A" "$EVENT_BODY" >/dev/null
case "$API_CODE" in
  200|201) ok "事件进流 → $API_CODE（契约文本写 200、I32 实现 201，按 2xx 收）" ;;
  401) bad "事件 401——DSH__EVENTS__TOKEN 没进容器（B29-I60 §三.2 的 9 个 env 之一）" ;;
  403) bad "事件 403——body 冒充了主体？本脚本不该带 principal" ;;
  *)   bad "事件进流失败（HTTP $API_CODE）" ;;
esac

step "3) 幂等：同一 event_id 再发一次"
api POST /v1/events "$DSH_TOKEN_A" "$EVENT_BODY" >/dev/null
assert_eq "$API_CODE" "200" "重复投递 → 200（幂等命中，不是 201）"

step "4) ticker 触发（POST /v1/ticker/fire）"
TICKER_BODY="$DEMO_LOG_DIR/ticker-a.json"
python3 - "$TICKER_BODY" "$ORG_A" <<'PY'
import json, sys
path, org = sys.argv[1], sys.argv[2]
json.dump({"orgId": org, "scheduleId": None, "at": None}, open(path, "w", encoding="utf-8"))
PY
api POST /v1/ticker/fire "${DSH_TICKER_TOKEN:-}" "$TICKER_BODY" >/dev/null
case "$API_CODE" in
  200|202) ok "ticker fire → $API_CODE" ;;
  401) bad "ticker 401——DSH_TICKER_TOKEN 没进容器（I60 §三.2）" ;;
  *)   bad "ticker fire 失败（HTTP $API_CODE）" ;;
esac
log "等 15s 让唤醒循环跑一轮（butler.ticker.intervalMs 默认 15000）"
sleep 15

step "5) 唤醒留痕（wake_log）+ 任务状态推进"
if command -v kubectl >/dev/null 2>&1; then
  NS="${DSH_PG_NS:-dsh23}"
  POD="${DSH_PG_POD:-postgres-0}"
  Q="select outcome, count(*) from wake_log where org_id='$ORG_A' group by 1 order by 2 desc;"
  if kubectl -n "$NS" exec "$POD" -- psql -U postgres -d dsh -tAc "$Q" >"$DEMO_LOG_DIR/wake.log" 2>"$DEMO_LOG_DIR/wake.err"; then
    cat "$DEMO_LOG_DIR/wake.log"
    assert_contains "$(cat "$DEMO_LOG_DIR/wake.log")" "ok" "wake_log 出现 outcome=ok（G2 的前半）"
  else
    bad "查 wake_log 失败：$(head -1 "$DEMO_LOG_DIR/wake.err")"
  fi
else
  log "没有 kubectl，跳过 wake_log 直查（请在发布机上补跑 G2 的 SQL）"
fi

api GET "/v1/tasks?orgId=$ORG_A&limit=50" "$DSH_TOKEN_A" >/dev/null
assert_eq "$API_CODE" "200" "任务列表仍可读"
STATUS="$(json_get "$(cat "$DEMO_LOG_DIR/last-body.json")" 'items.0.status')"
log "任务当前状态：${STATUS:-<未知>}（created → in_progress → done；管家认领后应离开 created）"

step "6) C7 留痕：成对 tool.call.started / tool.call.finished"
if command -v kubectl >/dev/null 2>&1; then
  NS="${DSH_PG_NS:-dsh23}"
  POD="${DSH_PG_POD:-postgres-0}"
  Q="select count(*) from wake_log where org_id='$ORG_A' and session_id is not null;"
  COUNT="$(kubectl -n "$NS" exec "$POD" -- psql -U postgres -d dsh -tAc "$Q" 2>/dev/null | tr -d '[:space:]')"
  assert_ge "${COUNT:-0}" "1" "wake_log 里有带 session_id 的唤醒（播报落到了管家会话）"
else
  log "没有 kubectl，跳过 C7 留痕核对"
fi

summary "组织 A 主流程"
