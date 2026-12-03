#!/bin/bash
# state.lib.sh — 26 批 VM 自动同步器共享库
# 被 dsh-sync.sh / dsh-update.sh / dsh-rollback.sh source。
# 纪律：只操作 dsh23 三个业务 Deployment（platform-core / engine-bridge / portal），
#       不碰 mongo / nats / postgres / minio 等中间件，也不碰范围外负载。

set -u

DSH_SYNC_DIR="${DSH_SYNC_DIR:-$HOME/dsh-sync}"
STATE_FILE="$DSH_SYNC_DIR/state.json"
PREV_FILE="$DSH_SYNC_DIR/previous.json"
META_FILE="$DSH_SYNC_DIR/image-meta.json"
TARGETS_ENV="$DSH_SYNC_DIR/targets.env"
SUPPRESS_FILE="$DSH_SYNC_DIR/suppress.json"
LOCK_FILE="$DSH_SYNC_DIR/lock"
RELEASES_DIR="${RELEASES_DIR:-$DSH_SYNC_DIR/releases}"
MANIFEST_FILE="${MANIFEST_FILE:-$RELEASES_DIR/latest.yaml}"
PREV_MANIFEST_FILE="${PREV_MANIFEST_FILE:-$RELEASES_DIR/batch-26.yaml}"
NAMESPACE="${NAMESPACE:-dsh23}"
ACR="${ACR:-crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com}"
ACR_NS="${ACR_NS:-dsh-agent}"
# B28-S00：镜像下发源改为 ACR 直连，取消「ACR pull → retag → push 30002」中转；
# IMAGE_REG 是拼接镜像引用的唯一前缀（$ACR/$ACR_NS）。REG/LOCAL_REPO 保留只为历史排查，
# 下发路径不再读取它们（Harbor 已按月 B28 下线，见 docs/reviews/B28-S00-回执.md）。
IMAGE_REG="$ACR/$ACR_NS"
REG="${REG:-192.168.66.10:30002}"
PORTAL_HEALTH_URL="${PORTAL_HEALTH_URL:-http://127.0.0.1:30180/health}"
ACR_ENV_FILE="${ACR_ENV_FILE:-$HOME/.dsh-secrets/acr.env}"

COMPONENTS="platform-core engine-bridge portal"

log() { echo "[$(date -Is)] $*"; }

# ---------- 镜像下发源（B28-S00） ----------

# targets.env 可用 IMAGE_REG_HOST / IMAGE_REG_NS 覆盖仓库主机与命名空间
# （例：临时切到另一个 Harbor/镜像站时只改配置，不改脚本）。缺省即代码内 ACR 常量。
apply_registry_overrides() {
  [ -f "$TARGETS_ENV" ] || { IMAGE_REG="$ACR/$ACR_NS"; return 0; }
  local v
  v=$(sed -n 's/^IMAGE_REG_HOST=//p' "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
  case "$v" in ""|hold) ;; *) ACR="$v" ;; esac
  v=$(sed -n 's/^IMAGE_REG_NS=//p' "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
  case "$v" in ""|hold) ;; *) ACR_NS="$v" ;; esac
  IMAGE_REG="$ACR/$ACR_NS"
  return 0
}

# image_ref <tag>：组件的完整镜像引用（需先 comp_info）。下发、回滚、验收统一用它，
# 避免各处各写一遍 "$REG/$LOCAL_REPO" 而产生分叉。
image_ref() {
  [ -n "${ACR_REPO:-}" ] || return 1
  printf '%s/%s/%s:%s\n' "$ACR" "$ACR_NS" "$ACR_REPO" "$1"
}

# acr_tag_exists <repo> <tag>：下发前预检 tag 是否真的在 ACR 上。
# rc：0=存在，2=网络/异常，3=鉴权失败，4=不存在（404）
acr_tag_exists() {
  local repo=$1 tag=$2 tok code
  tok=$(acr_token "$repo") || return $?
  [ -n "$tok" ] || return 3
  code=$(curl -s -o /dev/null -m 8 -w '%{http_code}' -H "Authorization: Bearer $tok" \
    -H "Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" \
    "https://$ACR/v2/$ACR_NS/$repo/manifests/$tag" 2>/dev/null) || return 2
  case "$code" in
    200) return 0 ;;
    404) return 4 ;;
    *)   return 2 ;;
  esac
}

# 组件映射：ACR 仓库名 / 30002 仓库名 / Deployment / 主容器 / init 容器（可为空）
# 注意：engine-bridge 在 30002 上叫 dsh-engine-bridge，在 ACR 上叫 engine-bridge，勿混。
# 降级口径（B27-I04）：targets.env 新表字段（ACR_REPO_<i> / LOCAL_REPO_<i> /
# K8S_DEPLOY_<i> / K8S_CONTAINER_<i>）存在即覆盖 case 默认；字段缺失/空 → 保留 case
# 回落值。目标名变体（K8S_DEPLOY 行的 TARGET 后缀字段）仅供人读，禁止脚本读取。
comp_info() {
  local _idx _env_val
  case "${1:-}" in
    platform-core) _idx=1; ACR_REPO=platform-core; LOCAL_REPO=myapps/platform-core;     DEPLOY=platform-core; MAIN_CTR=platform-core; INIT_CTR=ensure-nats-stream ;;
    engine-bridge) _idx=2; ACR_REPO=engine-bridge; LOCAL_REPO=myapps/dsh-engine-bridge; DEPLOY=engine-bridge; MAIN_CTR=engine-bridge; INIT_CTR="" ;;
    portal)        _idx=3; ACR_REPO=portal;        LOCAL_REPO=myapps/portal;             DEPLOY=portal;        MAIN_CTR=portal;        INIT_CTR="" ;;
    *) return 1 ;;
  esac
  if [ -f "$TARGETS_ENV" ]; then
    _env_val=$(sed -n "s/^ACR_REPO_${_idx}=//p" "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
    [ -n "$_env_val" ] && ACR_REPO="$_env_val"
    _env_val=$(sed -n "s/^LOCAL_REPO_${_idx}=//p" "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
    [ -n "$_env_val" ] && LOCAL_REPO="$_env_val"
    _env_val=$(sed -n "s/^K8S_DEPLOY_${_idx}=//p" "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
    [ -n "$_env_val" ] && DEPLOY="$_env_val"
    _env_val=$(sed -n "s/^K8S_CONTAINER_${_idx}=//p" "$TARGETS_ENV" | tail -n1 | tr -d ' \t\r')
    [ -n "$_env_val" ] && MAIN_CTR="$_env_val"
  fi
  # 显式守卫：必填映射字段为空直接失败，绝不把空 DEPLOY/MAIN_CTR 喂给 kubectl set image / delete。
  if [ -z "${DEPLOY:-}" ] || [ -z "${MAIN_CTR:-}" ] || [ -z "${ACR_REPO:-}" ] || [ -z "${LOCAL_REPO:-}" ]; then
    log "comp_info: $1 映射字段缺失（DEPLOY/MAIN_CTR/ACR_REPO/LOCAL_REPO 不得为空）"
    return 1
  fi
  return 0
}

# ---------- 发布清单（B27-I04：整体升级 / 整体回退的唯一真源） ----------

# manifest_get_tag <comp>：输出清单中该组件 tag；无清单 / 条目缺失 / tag 为空 → rc 1。
# 清单为 YAML 子集（batch + components.<comp>.tag[.digest]）；VM 无 PyYAML，用正则解析。
manifest_get_tag() {
  local comp=$1
  [ -f "$MANIFEST_FILE" ] || return 1
  MANIFEST_FILE="$MANIFEST_FILE" COMP="$comp" python3 - <<'PY'
import os, re, sys
f, comp = os.environ["MANIFEST_FILE"], os.environ["COMP"]
try:
    lines = open(f, encoding="utf-8").read().splitlines()
except Exception:
    sys.exit(1)
for i, ln in enumerate(lines):
    if re.match(rf"^\s*{re.escape(comp)}:\s*(#.*)?$", ln):
        base_indent = len(ln) - len(ln.lstrip())
        block = []
        for nxt in lines[i + 1:]:
            if not nxt.strip():
                continue
            ind = len(nxt) - len(nxt.lstrip())
            if ind <= base_indent:
                break
            block.append(nxt)
        m = re.search(r"^\s*tag:\s*([^\s#]+)", "\n".join(block), re.M)
        if m and m.group(1).strip():
            print(m.group(1).strip().strip('"').strip("'"))
            sys.exit(0)
sys.exit(1)
PY
}

# manifest_batch：输出清单批次号（人读审计用）；取不到输出空串。
manifest_batch() {
  [ -f "$MANIFEST_FILE" ] || { echo ""; return 1; }
  MANIFEST_FILE="$MANIFEST_FILE" python3 - <<'PY'
import os, re, sys
try:
    txt = open(os.environ["MANIFEST_FILE"], encoding="utf-8").read()
except Exception:
    sys.exit(1)
m = re.search(r"^\s*batch:\s*([^\s#]+)", txt, re.M)
print(m.group(1).strip().strip('"').strip("'") if m else "")
PY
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

# ---------- ACR 发现（按镜像构建时间排序，不按 tag 序号大小） ----------
# 背景：GitHub Actions run_number 从 1 重新计数，编号大小 ≠ 新旧；
# 旧 Gitee 构建的高序号 tag（如 v17）可能比新构建的 v1 更老。
# 口径：取 manifest → config blob 的 created 字段，按 created 降序选最新；
#       created 相同时再按 tag 序号降序 tie-break。

# 取某仓库 pull token；rc 2=网络不可达，3=鉴权失败
acr_token() {
  local repo=$1 hdr auth realm service
  hdr=$(curl -sS -m 8 -D - -o /dev/null "https://$ACR/v2/" 2>/dev/null) || return 2
  echo "$hdr" | grep -qi 'www-authenticate' || return 2
  auth=$(echo "$hdr" | grep -i 'www-authenticate' | sed 's/^[^:]*: *//')
  realm=$(echo "$auth" | sed -n 's/.*realm="\([^"]*\)".*/\1/p')
  service=$(echo "$auth" | sed -n 's/.*service="\([^"]*\)".*/\1/p')
  [ -n "$realm" ] || return 2
  curl -s -m 8 -u "$ACR_USERNAME:$ACR_PASSWORD" \
    "$realm?service=$service&scope=repository:$ACR_NS/$repo:pull" 2>/dev/null \
    | python3 -c 'import sys,json
try: print(json.load(sys.stdin).get("token",""))
except Exception: print("")'
}

# 取单 tag 镜像 config blob 的 created（ISO8601 UTC）；失败 rc 非 0
acr_tag_created() {
  local repo=$1 tag=$2 tok=$3 manifest amd cfg
  manifest=$(curl -s -m 8 -H "Authorization: Bearer $tok" \
    -H "Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" \
    "https://$ACR/v2/$ACR_NS/$repo/manifests/$tag") || return 2
  # index / manifest-list：挑 linux/amd64 子 manifest（跳过 attestation）
  amd=$(echo "$manifest" | python3 -c '
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
ms = d.get("manifests")
if not ms:
    sys.exit(0)
for m in ms:
    p = m.get("platform") or {}
    if p.get("architecture") == "amd64" and p.get("os") == "linux":
        print(m["digest"]); break
')
  if [ -n "$amd" ]; then
    manifest=$(curl -s -m 8 -H "Authorization: Bearer $tok" \
      -H "Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json" \
      "https://$ACR/v2/$ACR_NS/$repo/manifests/$amd") || return 2
  fi
  cfg=$(echo "$manifest" | python3 -c 'import sys,json
try: print(json.load(sys.stdin).get("config",{}).get("digest",""))
except Exception: print("")')
  [ -z "$cfg" ] && return 3
  curl -sL -m 8 -H "Authorization: Bearer $tok" "https://$ACR/v2/$ACR_NS/$repo/blobs/$cfg" \
    | python3 -c 'import sys,json
try: print(json.load(sys.stdin).get("created",""))
except Exception: sys.exit(4)'
}

# 发现最新镜像：输出 "TAG CREATED"。
# rc：0=成功，2=网络不可达，3=鉴权失败，4=无可用 tag
acr_discover() {
  local repo=$1 tok tags t created list=""
  tok=$(acr_token "$repo") || return $?
  [ -n "$tok" ] || return 3
  tags=$(curl -s -m 8 -H "Authorization: Bearer $tok" \
    "https://$ACR/v2/$ACR_NS/$repo/tags/list" \
    | python3 -c 'import sys,json
try: print(" ".join(json.load(sys.stdin).get("tags") or []))
except Exception: print("")')
  [ -n "$tags" ] || return 4
  for t in $tags; do
    created=$(acr_tag_created "$repo" "$t" "$tok") || continue
    [ -n "$created" ] && list+="$t|$created"$'\n'
  done
  [ -n "$list" ] || return 4
  LIST="$list" python3 - <<'PY'
import os, re
rows = []
for line in os.environ["LIST"].splitlines():
    if not line.strip():
        continue
    t, c = line.split("|", 1)
    m = re.fullmatch(r"v(\d+)", t)
    num = int(m.group(1)) if m else -1
    rows.append((c, num, t))
# created 降序；同 created 序号降序
rows.sort(key=lambda r: (r[0], r[1]), reverse=True)
print(rows[0][2], rows[0][0])
PY
}

# ---------- 镜像构建时间台账（内部文件，不属 state.json 契约） ----------

meta_get_created() {
  local comp=$1
  META_FILE="$META_FILE" COMP="$comp" python3 - <<'PY'
import json, os
f, c = os.environ["META_FILE"], os.environ["COMP"]
try:
    print(json.load(open(f)).get(c, {}).get("created", ""))
except Exception:
    print("")
PY
}

meta_set() {
  local comp=$1 tag=$2 created=$3
  META_FILE="$META_FILE" COMP="$comp" TAG="$tag" CREATED="$created" python3 - <<'PY'
import json, os, tempfile
f = os.environ["META_FILE"]
try:
    meta = json.load(open(f))
except Exception:
    meta = {}
meta[os.environ["COMP"]] = {"tag": os.environ["TAG"], "created": os.environ["CREATED"]}
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(f), prefix=".meta-", suffix=".tmp")
with os.fdopen(fd, "w") as fh:
    json.dump(meta, fh, ensure_ascii=False, indent=2)
os.replace(tmp, f)
PY
}

meta_clear() {
  local comp=$1
  META_FILE="$META_FILE" COMP="$comp" python3 - <<'PY'
import json, os, tempfile
f, c = os.environ["META_FILE"], os.environ["COMP"]
try:
    meta = json.load(open(f))
except Exception:
    meta = {}
meta.pop(c, None)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(f), prefix=".meta-", suffix=".tmp")
with os.fdopen(fd, "w") as fh:
    json.dump(meta, fh, ensure_ascii=False, indent=2)
os.replace(tmp, f)
PY
}

# ---------- 期望态收敛（targets.env 原子改写） ----------
# targets_set <comp> <hold|vN|''>：'' 表示移除该行；保留其余行与注释
targets_set() {
  local comp=$1 value=$2
  TARGETS_ENV="$TARGETS_ENV" COMP="$comp" VALUE="$value" python3 - <<'PY'
import os, tempfile, re
f, comp, value = os.environ["TARGETS_ENV"], os.environ["COMP"], os.environ["VALUE"]
lines = open(f, encoding="utf-8").read().splitlines() if os.path.exists(f) else []
pat = re.compile(rf"^{re.escape(comp)}=")
out, replaced = [], False
for ln in lines:
    if pat.match(ln):
        replaced = True
        if value:
            out.append(f"{comp}={value}")
    else:
        out.append(ln)
if not replaced and value:
    out.append(f"{comp}={value}")
os.makedirs(os.path.dirname(f), exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(f), prefix=".targets-", suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as fh:
    fh.write("\n".join(out) + "\n")
os.replace(tmp, f)
PY
}

# ---------- 回滚后短期抑制（避免 timer 与人工同分钟打架） ----------
# suppress_set <comp> <minutes>；suppress_active 输出抑制截止 epoch（已过期/无记录输出空）
suppress_set() {
  local comp=$1 minutes=$2
  SUPPRESS_FILE="$SUPPRESS_FILE" COMP="$comp" MIN="$minutes" python3 - <<'PY'
import json, os, time, tempfile
f, comp, mins = os.environ["SUPPRESS_FILE"], os.environ["COMP"], float(os.environ["MIN"])
try: d = json.load(open(f))
except Exception: d = {}
d[comp] = int(time.time() + mins * 60)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(f), prefix=".supp-", suffix=".tmp")
with os.fdopen(fd, "w") as fh: json.dump(d, fh, indent=2)
os.replace(tmp, f)
PY
}

suppress_active() {
  local comp=$1
  SUPPRESS_FILE="$SUPPRESS_FILE" COMP="$comp" python3 - <<'PY'
import json, os, time
f, comp = os.environ["SUPPRESS_FILE"], os.environ["COMP"]
try: d = json.load(open(f))
except Exception: d = {}
u = d.get(comp, 0)
print(u if u and time.time() < u else "")
PY
}

suppress_clear() {
  local comp=$1
  SUPPRESS_FILE="$SUPPRESS_FILE" COMP="$comp" python3 - <<'PY'
import json, os, tempfile
f, comp = os.environ["SUPPRESS_FILE"], os.environ["COMP"]
try: d = json.load(open(f))
except Exception: d = {}
d.pop(comp, None)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(f), prefix=".supp-", suffix=".tmp")
with os.fdopen(fd, "w") as fh: json.dump(d, fh, indent=2)
os.replace(tmp, f)
PY
}

# ---------- state.json 回滚标记（内部扩展字段，pinned/lastResult 口径不变） ----------
# state_mark_rollback <comp> <tag> <held|pinned>：rollback 段记录当前人工回滚保持态，history 留痕
state_mark_rollback() {
  local comp=$1 tag=$2 mode=$3
  STATE_FILE="$STATE_FILE" COMP="$comp" TAG="$tag" MODE="$mode" python3 - <<'PY'
import json, os, datetime, tempfile
f = os.environ["STATE_FILE"]
try: state = json.load(open(f))
except Exception: state = {"pinned": {}, "updatedAt": "", "lastResult": "ok", "lastError": "", "history": []}
now = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
state.setdefault("rollback", {})[os.environ["COMP"]] = {
    "mode": os.environ["MODE"], "tag": os.environ["TAG"], "at": now}
state.setdefault("history", []).append(
    {"tag": os.environ["TAG"], "at": now, "result": "rollback-" + os.environ["MODE"]})
state["history"] = state["history"][-30:]
state["updatedAt"] = now
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(f), prefix=".state-", suffix=".tmp")
with os.fdopen(fd, "w") as fh: json.dump(state, fh, ensure_ascii=False, indent=2)
os.replace(tmp, f)
PY
}

