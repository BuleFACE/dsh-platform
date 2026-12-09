#!/usr/bin/env bash
# B33 · G-3 门面基线门（判据见 `docs/reviews/B33-立项书.md` §六 G-3）
#
# 抓三组**现状**响应样本（flag off，未开 DSH_COMMAND_BUS）：
#   ① POST /v1/chat/completions        —— OpenAI 门面（同步转流）
#   ② POST /v1/sessions                —— 台账里的"建会话"端点（现状是 404，原样记录）
#      + POST /internal/sessions       —— 现状真正建会话的内部端点（拿到 sid 才能抓 ③）
#   ③ GET  /v1/sessions/{sid}/agui/*   —— snapshot / events / stream
#
# 三把令牌别混用（2026-12-09 现场实测）：
#   FACADE_KEY      = DSH__FACADE__APIKEY           → `Authorization: Bearer`（①）
#   INTERNAL_TOKEN  = DSH__ARCHIVE__INTERNALTOKEN   → `X-Internal-Token`（② internal/sessions、台账）
#   C7_TOKEN        = DSH__C7__INTERNAL_TOKEN       → `X-Internal-Token`（③ agui/*）
#   `session.controller.d.ts` 的注释写"agui 与 archive 同一套令牌"，与实现不符；实测 agui 只认 C7 令牌，
#   拿 archive 令牌打会 401 `无效的 C7 内部令牌`。本脚本按**实现**采集，差异见 G-3 回执 §四。
#
# 样本落 `docs/reviews/assets/B33-G3/`，**先脱敏再落盘**：抓完立刻用 sed 抹掉三把令牌明文，
# 并把 >8KiB 的正文截断（保留头部语义）。
#
# 用法（测试机 192.168.66.10，platform-core ClusterIP）：
#   POD=$(kubectl -n dsh23 get pod -l app=platform-core -o jsonpath='{.items[0].metadata.name}')
#   export BASE_URL=http://10.43.16.68:3100
#   export FACADE_KEY=$(kubectl -n dsh23 exec "$POD" -c platform-core -- printenv DSH__FACADE__APIKEY)
#   export INTERNAL_TOKEN=$(kubectl -n dsh23 exec "$POD" -c platform-core -- printenv DSH__ARCHIVE__INTERNALTOKEN)
#   export C7_TOKEN=$(kubectl -n dsh23 exec "$POD" -c platform-core -- printenv DSH__C7__INTERNAL_TOKEN)
#   bash scripts/ci/b33-g3-capture.sh
#
# 退出码：0 = 三组都拿到了响应（不判状态码好坏，基线只记录不评价）；1 = 有组连不上。
set -uo pipefail

BASE_URL=${BASE_URL:-http://127.0.0.1:3100}
: "${FACADE_KEY:?需要 FACADE_KEY（DSH__FACADE__APIKEY）}"
: "${INTERNAL_TOKEN:?需要 INTERNAL_TOKEN（DSH__ARCHIVE__INTERNALTOKEN）}"
: "${C7_TOKEN:?需要 C7_TOKEN（DSH__C7__INTERNAL_TOKEN）}"
SID=${SID:-s-b33g3probe}
USER_ID=${USER_ID:-u-b33-g3}
OUT=${OUT:-docs/reviews/assets/B33-G3}
MAX_BODY_BYTES=${MAX_BODY_BYTES:-8192}
MODEL=${MODEL:-dsh-default}

mkdir -p "$OUT"
rm -f "$OUT"/*.txt "$OUT"/*.json 2>/dev/null

CODES=()
fails=0

sanitize() {
  local f
  for f in "$@"; do
    [ -f "$f" ] || continue
    sed -i \
      -e "s/${FACADE_KEY//\//\\/}/<REDACTED_FACADE_KEY>/g" \
      -e "s/${INTERNAL_TOKEN//\//\\/}/<REDACTED_INTERNAL_TOKEN>/g" \
      -e "s/${C7_TOKEN//\//\\/}/<REDACTED_C7_TOKEN>/g" \
      -e 's/\(Authorization: *Bearer *\)[^[:space:]]*/\1<REDACTED>/Ig' \
      -e 's/\(X-Internal-Token: *\)[^[:space:]]*/\1<REDACTED>/Ig' \
      "$f"
  done
}

# cap <name> <curl args...>
cap() {
  local name=$1; shift
  local code rc maxt=${CAP_MAX_TIME:-90}
  code=$(curl -sS -m "$maxt" -D "$OUT/$name.headers.txt" -o "$OUT/$name.body.raw" -w '%{http_code}' "$@" 2>"$OUT/$name.curl-err.txt")
  rc=$?
  if [ $rc -ne 0 ]; then
    # SSE 端点是长连接：拿到 200 + 首批事件后超时**属预期**，不算失败
    if [ "${CAP_ALLOW_TIMEOUT:-0}" = "1" ] && [ "$rc" -eq 28 ] && [ "$code" = "200" ]; then
      printf '%s  %s (SSE 长连接，%ss 后主动断开属预期)\n' "$code" "$name" "$maxt" | tee -a "$OUT/00-codes.txt"
      code="200(sse-hold)"
    else
      printf 'ERR(curl_rc=%s)  %s\n' "$rc" "$name" | tee -a "$OUT/00-codes.txt"
      fails=$((fails + 1))
      code="000"
    fi
  else
    printf '%s  %s\n' "$code" "$name" | tee -a "$OUT/00-codes.txt"
  fi
  CODES+=("$name=$code")
  # 截断 + 脱敏
  head -c "$MAX_BODY_BYTES" "$OUT/$name.body.raw" > "$OUT/$name.body.txt" 2>/dev/null
  local sz
  sz=$(wc -c < "$OUT/$name.body.raw" 2>/dev/null || echo 0)
  if [ "$sz" -gt "$MAX_BODY_BYTES" ]; then
    printf '\n... [truncated: original %s bytes]\n' "$sz" >> "$OUT/$name.body.txt"
  fi
  rm -f "$OUT/$name.body.raw"
  sanitize "$OUT/$name.body.txt" "$OUT/$name.headers.txt" "$OUT/$name.curl-err.txt"
}

echo "== G-3 抓样 start $(date -Iseconds) base=$BASE_URL sid=$SID" | tee "$OUT/00-meta.txt"

# ① chat/completions
cap 01-POST-chat-completions \
  -X POST "$BASE_URL/v1/chat/completions" \
  -H "Authorization: Bearer $FACADE_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"B33-G3 baseline probe: reply with the single word OK\"}],\"stream\":false}"

# ② /v1/sessions（台账口径）与 /internal/sessions（现状真实入口）
cap 02-POST-v1-sessions \
  -X POST "$BASE_URL/v1/sessions" \
  -H "X-Internal-Token: $INTERNAL_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{}'

cap 03-POST-internal-sessions \
  -X POST "$BASE_URL/internal/sessions" \
  -H "X-Internal-Token: $INTERNAL_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"userId\":\"$USER_ID\",\"sessionId\":\"$SID\"}"

# ③ agui 三端点（用 ② 拿到的 sid；令牌是 C7 那把）
cap 04-GET-agui-snapshot "$BASE_URL/v1/sessions/$SID/agui/snapshot" -H "X-Internal-Token: $C7_TOKEN"
cap 05-GET-agui-events "$BASE_URL/v1/sessions/$SID/agui/events?limit=5" -H "X-Internal-Token: $C7_TOKEN"
CAP_MAX_TIME=15 CAP_ALLOW_TIMEOUT=1 cap 06-GET-agui-stream "$BASE_URL/v1/sessions/$SID/agui/stream" -H "X-Internal-Token: $C7_TOKEN" -H 'Accept: text/event-stream'

# 收尾：关掉探针会话（幂等；失败不影响基线）
CLOSE_CODE=$(curl -sS -m 30 -o "$OUT/07-DELETE-internal-sessions.body.txt" -w '%{http_code}' \
  -X DELETE "$BASE_URL/internal/sessions/$SID?reason=b33-g3-baseline" -H "X-Internal-Token: $INTERNAL_TOKEN")
printf '%s  %s\n' "$CLOSE_CODE" "07-DELETE-internal-sessions" | tee -a "$OUT/00-codes.txt"
sanitize "$OUT/07-DELETE-internal-sessions.body.txt"

# 结果清单
{
  printf '{\n  "gate": "G-3",\n  "baseUrl": "%s",\n  "probeSessionId": "%s",\n  "capturedAt": "%s",\n  "codes": [\n' \
    "$BASE_URL" "$SID" "$(date -Iseconds)"
  printf '    "%s"' "${CODES[0]}"
  for c in "${CODES[@]:1}"; do printf ',\n    "%s"' "$c"; done
  printf '\n  ],\n  "curlFailures": %s\n}\n' "$fails"
} > "$OUT/00-result.json"

echo "== 输出目录：$OUT" | tee -a "$OUT/00-meta.txt"
[ "$fails" -eq 0 ] || exit 1
exit 0
