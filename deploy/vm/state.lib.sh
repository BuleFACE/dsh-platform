#!/bin/bash
# state.lib.sh — 26 批 VM 自动同步器共享库
# 被 dsh-sync.sh / dsh-update.sh / dsh-rollback.sh source。
# 纪律：只操作 dsh23 三个业务 Deployment（platform-core / engine-bridge / portal），
#       不碰 mongo / nats / postgres / minio 等中间件，也不碰范围外负载。

set -u

DSH_SYNC_DIR="${DSH_SYNC_DIR:-$HOME/dsh-sync}"
STATE_FILE="$DSH_SYNC_DIR/state.json"
PREV_FILE="$DSH_SYNC_DIR/previous.json"
TARGETS_ENV="$DSH_SYNC_DIR/targets.env"
LOCK_FILE="$DSH_SYNC_DIR/lock"
NAMESPACE="${NAMESPACE:-dsh23}"
ACR="${ACR:-crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com}"
ACR_NS="${ACR_NS:-dsh-agent}"
REG="${REG:-192.168.66.10:30002}"
PORTAL_HEALTH_URL="${PORTAL_HEALTH_URL:-http://127.0.0.1:30180/health}"
ACR_ENV_FILE="${ACR_ENV_FILE:-$HOME/.dsh-secrets/acr.env}"

COMPONENTS="platform-core engine-bridge portal"

log() { echo "[$(date -Is)] $*"; }

# 组件映射：ACR 仓库名 / 30002 仓库名 / Deployment / 主容器 / init 容器（可为空）
# 注意：engine-bridge 在 30002 上叫 dsh-engine-bridge，在 ACR 上叫 engine-bridge，勿混。
comp_info() {
  case "${1:-}" in
    platform-core) ACR_REPO=platform-core; LOCAL_REPO=myapps/platform-core;     DEPLOY=platform-core; MAIN_CTR=platform-core; INIT_CTR=ensure-nats-stream ;;
    engine-bridge) ACR_REPO=engine-bridge; LOCAL_REPO=myapps/dsh-engine-bridge; DEPLOY=engine-bridge; MAIN_CTR=engine-bridge; INIT_CTR="" ;;
    portal)        ACR_REPO=portal;        LOCAL_REPO=myapps/portal;             DEPLOY=portal;        MAIN_CTR=portal;        INIT_CTR="" ;;
    *) return 1 ;;
  esac
}

# 现网某组件主容器镜像的 tag 后缀（冒号后一段）
live_tag() {
  local comp=$1
  comp_info "$comp" || return 1
  local img
  img=$(kubectl -n "$NAMESPACE" get deployment "$DEPLOY" -o \
    jsonpath="{.spec.template.spec.containers[?(@.name==\"$MAIN_CTR\")].image}" 2>/dev/null)
  echo "${img##*:}"
}

# ---------- state.json 读写（契约结构见 README；原子写：tmp + rename） ----------

state_seed_if_missing() {
  mkdir -p "$DSH_SYNC_DIR"
  [ -f "$STATE_FILE" ] && return 0
  log "state.json 不存在，按现网 Deployment 镜像种子初始化"
  local ts="" c t
  for c in $COMPONENTS; do
    comp_info "$c" || continue
    t=$(live_tag "$c")
    ts+="${c}|${t}"$'\n'
  done
  SEED_TSV="$ts" python3 - "$STATE_FILE" "$PREV_FILE" <<'PY'
import json, os, sys, datetime
state_f, prev_f = sys.argv[1], sys.argv[2]
now = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
pinned, prev, hist = {}, {}, []
for line in os.environ["SEED_TSV"].splitlines():
    if not line.strip():
        continue
    c, t = line.split("|", 1)
    pinned[c] = t
    prev[c] = t
    hist.append({"tag": t, "at": now, "result": "ok"})
state = {"pinned": pinned, "updatedAt": now, "lastResult": "ok",
         "lastError": "", "history": hist}
json.dump(state, open(state_f, "w"), ensure_ascii=False, indent=2)
json.dump(prev, open(prev_f, "w"), ensure_ascii=False, indent=2)
PY
}

# 读取 pinned[comp]；无 state 输出空串
state_get_pinned() {
  local comp=$1
  STATE_FILE="$STATE_FILE" COMP="$comp" python3 - <<'PY'
import json, os
f, comp = os.environ["STATE_FILE"], os.environ["COMP"]
try:
    print(json.load(open(f)).get("pinned", {}).get(comp, ""))
except Exception:
    print("")
PY
}

# 读取上一个成功 tag（previous.json，内部台账，不属于 state.json 契约）
state_get_prev() {
  local comp=$1
  PREV_FILE="$PREV_FILE" COMP="$comp" python3 - <<'PY'
import json, os
f, comp = os.environ["PREV_FILE"], os.environ["COMP"]
try:
    print(json.load(open(f)).get(comp, ""))
except Exception:
    print("")
PY
}

# 内部通用写库：state_apply <success|failure> <comp> <tag> <error>
state_apply() {
  local mode=$1 comp=$2 tag=$3 err=$4
  STATE_FILE="$STATE_FILE" PREV_FILE="$PREV_FILE" MODE="$mode" COMP="$comp" \
    TAG="$tag" ERR="$err" python3 - <<'PY'
import json, os, sys, datetime, tempfile
state_f, prev_f = os.environ["STATE_FILE"], os.environ["PREV_FILE"]
mode, comp, tag, err = os.environ["MODE"], os.environ["COMP"], os.environ["TAG"], os.environ["ERR"]
now = datetime.datetime.now().astimezone().isoformat(timespec="seconds")

def load(f, default):
    try:
        return json.load(open(f))
    except Exception:
        return default

state = load(state_f, {"pinned": {}, "updatedAt": now, "lastResult": "ok",
                       "lastError": "", "history": []})
prev = load(prev_f, {})
pinned = state.setdefault("pinned", {})
old = pinned.get(comp, prev.get(comp, ""))

if mode == "success":
    prev[comp] = old
    pinned[comp] = tag
    state["lastResult"] = "ok"
    state["lastError"] = ""
    state.setdefault("history", []).append({"tag": tag, "at": now, "result": "ok"})
else:
    # 失败 undo 后现场回到变更前版本（old pinned），pinned 对齐 old；
    # previous.json 保留更早一版成功 tag，供手工回滚默认值使用。
    pinned[comp] = old
    state["lastResult"] = "failed"
    state["lastError"] = err
    state.setdefault("history", []).append({"tag": tag, "at": now, "result": "failed"})

state["updatedAt"] = now
state["history"] = state.get("history", [])[-30:]

for f, data in ((state_f, state), (prev_f, prev)):
    d = os.path.dirname(f)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".state-", suffix=".tmp")
    with os.fdopen(fd, "w") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, f)
PY
}

state_record_success() { state_apply success "$1" "$2" ""; }
state_record_failure() { state_apply failure "$1" "$2" "$3"; }

# 仅刷新 updatedAt（跳过/无变更轮次用）
state_touch() {
  STATE_FILE="$STATE_FILE" python3 - <<'PY'
import json, os, sys, datetime, tempfile
f = os.environ["STATE_FILE"]
try:
    state = json.load(open(f))
except Exception:
    sys.exit(0)
state["updatedAt"] = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(f), prefix=".state-", suffix=".tmp")
with os.fdopen(fd, "w") as fh:
    json.dump(state, fh, ensure_ascii=False, indent=2)
os.replace(tmp, f)
PY
}

# 健康检查：6 次重试、间隔 6s（新 Pod 预热期 /health 可能短暂拒连，避免误判 undo）
health_check() {
  local i code
  for i in $(seq 1 6); do
    code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$PORTAL_HEALTH_URL")
    if [ "$code" = "200" ]; then return 0; fi
    log "HEALTH_WAIT code=$code (retry $i/6)"
    sleep 6
  done
  echo "$code"
  return 1
}

# ---------- ACR 发现 ----------

# 取某 ACR 仓库最新 v<N> tag。
# 输出 tag；返回码：0=成功，2=网络不可达，3=登录/鉴权失败，4=仓库无 vN tag
acr_latest_tag() {
  local repo=$1 hdr auth realm service tok resp
  hdr=$(curl -sS -m 8 -D - -o /dev/null "https://$ACR/v2/" 2>/dev/null) || return 2
  echo "$hdr" | grep -qi 'www-authenticate' || return 2
  auth=$(echo "$hdr" | grep -i 'www-authenticate' | sed 's/^[^:]*: *//')
  realm=$(echo "$auth" | sed -n 's/.*realm="\([^"]*\)".*/\1/p')
  service=$(echo "$auth" | sed -n 's/.*service="\([^"]*\)".*/\1/p')
  [ -n "$realm" ] || return 2

  tok=$(curl -s -m 8 -u "$ACR_USERNAME:$ACR_PASSWORD" \
    "$realm?service=$service&scope=repository:$ACR_NS/$repo:pull" 2>/dev/null \
    | python3 -c 'import sys,json
try: print(json.load(sys.stdin).get("token",""))
except Exception: print("")')
  [ -n "$tok" ] || return 3

  resp=$(curl -s -m 8 -H "Authorization: Bearer $tok" \
    "https://$ACR/v2/$ACR_NS/$repo/tags/list" 2>/dev/null) || return 2
  echo "$resp" | python3 -c '
import sys, json, re
try:
    tags = (json.load(sys.stdin).get("tags") or [])
except Exception:
    sys.exit(3)
vn = [t for t in tags if re.fullmatch(r"v[0-9]+", t)]
if not vn:
    sys.exit(4)
vn.sort(key=lambda t: int(t[1:]))
print(vn[-1])'
}

# 解析某组件本次目标 tag：targets.env 显式指定 > hold > ACR 最新 vN。
# 输出 HOLD 表示被钉住不升级；其余为目标 tag。失败码透传 acr_latest_tag。
target_for() {
  local comp=$1 v
  comp_info "$comp" || return 1
  if [ -f "$TARGETS_ENV" ]; then
    v=$(sed -n "s/^${comp}=//p" "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
    if [ -n "$v" ]; then
      [ "$v" = "hold" ] && { echo "HOLD"; return 0; }
      echo "$v"; return 0
    fi
  fi
  acr_latest_tag "$ACR_REPO"
}
