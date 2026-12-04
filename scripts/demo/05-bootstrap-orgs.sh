#!/usr/bin/env bash
# 演示前置：把组织 A / B 的配置写出来、把组织 A 的管家预设发布掉。
#
# 这是整场演示唯一的"手工数据准备"，跑一次即可（幂等：
# 已存在就用 If-Match 拿到的 updatedAt 覆盖，不存在就用 `If-Match: *` 新建）。
#
# 用法：
#   DSH_TOKEN_A=... DSH_TOKEN_B=... bash scripts/demo/05-bootstrap-orgs.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
# shellcheck source=lib.sh
. ./lib.sh

require_bin curl
require_bin python3
: "${DSH_TOKEN_A:?必须给 DSH_TOKEN_A}"
: "${DSH_TOKEN_B:?必须给 DSH_TOKEN_B}"

# put_org_config <orgId> <token> <name> <职责,分隔> <上级|-> <订阅,分隔>
put_org_config() {
  local org="$1" token="$2" name="$3" duties="$4" parent="$5" subs="$6"
  local body="$DEMO_LOG_DIR/cfg-$org.json"

  # 先 GET：拿到就带上版本做覆盖；403 ORG_MISMATCH 说明这行还不存在 → 用 `*` 新建
  api GET "/v1/orgs/$org/config" "$token" >/dev/null
  local ifmatch='*'
  case "$API_CODE" in
    200) ifmatch="$(json_get "$(cat "$DEMO_LOG_DIR/last-body.json")" 'updatedAt')" ;;
    403) ifmatch='*' ;;
    401) bad "$org：令牌 401（org.token 没配？）"; return 1 ;;
    *)   log "$org：GET 返回 $API_CODE，按新建处理" ;;
  esac

  python3 - "$body" "$name" "$duties" "$parent" "$subs" <<'PY'
import json, sys
path, name, duties, parent, subs = sys.argv[1:6]
json.dump({
    "name": name,
    "responsibilities": [d for d in duties.split(',') if d],
    "parentOrgId": None if parent in ("-", "") else parent,
    "members": [],
    "subscriptions": [s for s in subs.split(',') if s],
    "schedules": [],
}, open(path, "w", encoding="utf-8"), ensure_ascii=False)
PY

  api PUT "/v1/orgs/$org/config" "$token" "$body" -H "If-Match: $ifmatch" >/dev/null
  case "$API_CODE" in
    200|201) ok "$org 配置已写入（If-Match=${ifmatch:0:19}…，HTTP $API_CODE）" ;;
    409) bad "$org 配置版本冲突（409）——先重新 GET 再写" ;;
    428) bad "$org 配置缺 If-Match（428）——本脚本不该漏" ;;
    *)   bad "$org 配置写入失败（HTTP $API_CODE）" ;;
  esac
}

step "1) 组织配置"
put_org_config "$ORG_A" "$DSH_TOKEN_A" "战略部（演示 A）" "年度规划,季度复盘" - "org.morning"
put_org_config "$ORG_B" "$DSH_TOKEN_B" "交付部（演示 B）" "交付保障" - "org.morning"

step "2) 组织 A 的管家预设"
PRESET_BODY="$DEMO_LOG_DIR/preset-a.json"
python3 - "$PRESET_BODY" "$ORG_A" <<'PY'
import json, sys
path, org = sys.argv[1], sys.argv[2]
# manifest 原样透传：digest 由服务端对"规范化后"的 manifest 算，客户端不插一脚
json.dump({
    "name": "晨会管家（演示）",
    "orgId": org,
    "manifest": {
        "agent": {"preset": "butler", "displayName": "晨会管家"},
        "tools": ["task.ls", "task.update", "event.emit"],
    },
}, open(path, "w", encoding="utf-8"), ensure_ascii=False)
PY
api POST /v1/presets "$DSH_TOKEN_A" "$PRESET_BODY" >/dev/null
case "$API_CODE" in
  201) PRESET_ID="$(json_get "$(cat "$DEMO_LOG_DIR/last-body.json")" 'id')"
       ok "预设已建：${PRESET_ID}"
       api POST "/v1/presets/${PRESET_ID}/publish" "$DSH_TOKEN_A" "" -H 'Idempotency-Key: demo-bootstrap-1' >/dev/null
       case "$API_CODE" in
         200|201|202) ok "预设已发布（管家可用这份预设被唤醒）" ;;
         409) ok "预设已是 published（幂等，重复跑无妨）" ;;
         *)   bad "发布预设失败（HTTP $API_CODE）" ;;
       esac ;;
  409) ok "预设已存在（幂等）" ;;
  401) bad "建预设 401——org.token 没进容器（I60 §三.2）" ;;
  *)   bad "建预设失败（HTTP $API_CODE）" ;;
esac

summary "演示前置（组织 + 预设）"
