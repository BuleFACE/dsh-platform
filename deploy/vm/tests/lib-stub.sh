#!/bin/bash
# lib-stub.sh — B27-I05 失败注入用例共享打桩脚手架。
# 纪律：所有故障都在临时目录内打桩（假 kubectl / 假 curl / 假 docker / 假 state.json），
#       绝不删除、停止、重启线上 Pod；用例退出时 trap 清理整个临时目录。
# 超时阈值可注入：STUB_ROLLOUT_TIMEOUT（默认 300s，对齐 dsh-update.sh 的 rollout 超时口径）；
#       桩内 rollout status 按模式直接返回成功/失败，不真实等待 300s。
set -u

STUB_DIR=""
STUB_COMP=""
STUB_BIN=""
STUB_MODEL=""

# stub_setup <comp> <state.lib.sh 路径>：建沙箱、写桩件、隔离 state 台账、source 共享库
stub_setup() {
  STUB_COMP=${1:?}
  local state_lib=${2:?}
  STUB_DIR=$(mktemp -d "${TMPDIR:-/tmp}/dsh-i05-XXXXXX")
  STUB_BIN="$STUB_DIR/bin"
  STUB_MODEL="$STUB_DIR/model"
  mkdir -p "$STUB_BIN" "$STUB_MODEL/deploy" "$STUB_MODEL/svc"

  # 隔离 state 台账：全部指向临时目录，不读不写 ~/dsh-sync/state.json
  export DSH_SYNC_DIR="$STUB_DIR"
  export STATE_FILE="$STUB_DIR/state.json"
  export PREV_FILE="$STUB_DIR/previous.json"
  export META_FILE="$STUB_DIR/image-meta.json"
  export TARGETS_ENV="$STUB_DIR/targets.env"
  export SUPPRESS_FILE="$STUB_DIR/suppress.json"
  export LOCK_FILE="$STUB_DIR/lock"
  export STUB_DIR STUB_COMP STUB_MODEL

  # shellcheck source=/dev/null
  source "$state_lib"
  comp_info "$STUB_COMP" || { echo "stub_setup: unknown component $STUB_COMP" >&2; return 2; }

  # 导出库内常量，供桩子进程读取
  export NAMESPACE ACR ACR_NS REG PORTAL_HEALTH_URL

  local baseline_img="$REG/$LOCAL_REPO:v1"
  cat > "$STUB_MODEL/deploy/$STUB_COMP.json" <<JSON
{
  "replicas": 1,
  "ready": 1,
  "available": 1,
  "image": "$baseline_img",
  "prevImage": "$baseline_img",
  "revision": 12,
  "prevRevision": 12
}
JSON
  cat > "$STUB_MODEL/svc/$STUB_COMP.json" <<JSON
{ "clusterIP": "10.43.99.1" }
JSON

  # 种子 state.json / previous.json（基线 lastResult=ok，pinned=v1）
  python3 - "$STATE_FILE" "$PREV_FILE" "$STUB_COMP" <<'PY'
import json, os, sys, datetime
state_f, prev_f, comp = sys.argv[1], sys.argv[2], sys.argv[3]
now = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
json.dump({"pinned": {comp: "v1"}, "updatedAt": now, "lastResult": "ok",
           "lastError": "", "history": []}, open(state_f, "w"), ensure_ascii=False, indent=2)
json.dump({comp: "v1"}, open(prev_f, "w"), ensure_ascii=False, indent=2)
PY

  stub_write_fake_bin
  export PATH="$STUB_BIN:$PATH"
  echo healthy > "$STUB_DIR/mode"
  echo 200 > "$STUB_DIR/probe-code"
  trap stub_cleanup EXIT
}

stub_cleanup() { rm -rf "$STUB_DIR"; }

# ---- 桩件：假 kubectl / 假 curl / 假 docker（只响应本库与更新决策用到的固定调用）----
stub_write_fake_bin() {
  cat > "$STUB_BIN/kubectl" <<'KT'
#!/bin/bash
set -u
STUB_DIR="${STUB_DIR:?}"; COMP="${STUB_COMP:?}"
echo "kubectl $*" >> "$STUB_DIR/kubectl.log"
line="$*"
model="$STUB_DIR/model/deploy/$COMP.json"
svcm="$STUB_DIR/model/svc/$COMP.json"
mode=$(cat "$STUB_DIR/mode" 2>/dev/null || echo healthy)

if [[ "$line" == *"get deployment"* ]]; then
  if [[ "$line" == *status.replicas* ]]; then
    python3 -c 'import json,sys;m=json.load(open(sys.argv[1]));print(m["replicas"],m["ready"],m["available"])' "$model"
  elif [[ "$line" == *containers* ]]; then
    python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["image"])' "$model"
  fi
  exit 0
fi
if [[ "$line" == *"get svc"* || "$line" == *"get service"* ]]; then
  python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("clusterIP",""))' "$svcm"
  exit 0
fi
if [[ "$line" == *"set image"* ]]; then
  newimg=""
  for a in "$@"; do case "$a" in *=*) newimg="${a#*=}";; esac; done
  python3 - "$model" "$newimg" "$mode" <<'PY'
import json, sys
model, newimg, mode = sys.argv[1], sys.argv[2], sys.argv[3]
m = json.load(open(model))
m["prevImage"] = m["image"]
m["prevRevision"] = int(m["revision"])
if newimg:
    m["image"] = newimg
m["revision"] = int(m["revision"]) + 1
if mode == "rollout-timeout":
    m["ready"] = 0
    m["available"] = 0
json.dump(m, open(model, "w"), ensure_ascii=False, indent=2)
PY
  exit 0
fi
if [[ "$line" == *"rollout status"* ]]; then
  [ "$mode" = "rollout-timeout" ] && exit 1
  exit 0
fi
if [[ "$line" == *"rollout undo"* ]]; then
  python3 - "$model" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
m["image"] = m["prevImage"]
m["revision"] = int(m["prevRevision"])
m["ready"] = 1
m["available"] = 1
json.dump(m, open(sys.argv[1], "w"), ensure_ascii=False, indent=2)
PY
  exit 0
fi
exit 0
KT

  cat > "$STUB_BIN/curl" <<'CT'
#!/bin/bash
set -u
STUB_DIR="${STUB_DIR:?}"
mode=$(cat "$STUB_DIR/mode" 2>/dev/null || echo healthy)
line="$*"
# ACR 令牌/发现调用：不可达模式返回网络错误（rc 7）
if [[ "$line" == *"crpi-"* || "$line" == *"/v2/"* ]]; then
  if [ "$mode" = "acr-unreachable" ]; then exit 7; fi
  echo '{"token":"stub-token"}'; exit 0
fi
code=$(cat "$STUB_DIR/probe-code" 2>/dev/null || echo 200)
if [[ "$line" == *'%{http_code}'* ]]; then echo "$code"; else echo "stub-body"; fi
[ "$code" = "200" ] && exit 0 || exit 22
CT

  cat > "$STUB_BIN/docker" <<'DK'
#!/bin/bash
set -u
STUB_DIR="${STUB_DIR:?}"
mode=$(cat "$STUB_DIR/mode" 2>/dev/null || echo healthy)
line="$*"
case "$line" in
  *login*)
    case "$mode" in
      bad-credentials) echo "stub: 401 unauthorized" >&2; exit 1 ;;
      acr-unreachable) echo "stub: network unreachable" >&2; exit 1 ;;
      *) exit 0 ;;
    esac ;;
  *pull*)
    case "$mode" in
      missing-tag) echo "stub: manifest unknown" >&2; exit 1 ;;
      acr-unreachable) echo "stub: network unreachable" >&2; exit 1 ;;
      *) exit 0 ;;
    esac ;;
  *) exit 0 ;;
esac
DK
  chmod +x "$STUB_BIN/kubectl" "$STUB_BIN/curl" "$STUB_BIN/docker"
}

# ---- 场景控制 ----
stub_inject() { echo "$1" > "$STUB_DIR/mode"; }
stub_heal() { echo healthy > "$STUB_DIR/mode"; echo 200 > "$STUB_DIR/probe-code"; }

# ---- 现场读取 ----
stub_last_result() {
  python3 -c 'import json,os;print(json.load(open(os.environ["STATE_FILE"])).get("lastResult",""))'
}
stub_last_error() {
  python3 -c 'import json,os;print(json.load(open(os.environ["STATE_FILE"])).get("lastError",""))'
}
stub_image() {
  python3 -c 'import json,os;print(json.load(open(os.environ["STUB_MODEL"]+"/deploy/"+os.environ["STUB_COMP"]+".json"))["image"])'
}
stub_revision() {
  python3 -c 'import json,os;print(json.load(open(os.environ["STUB_MODEL"]+"/deploy/"+os.environ["STUB_COMP"]+".json"))["revision"])'
}
stub_snapshot() {
  stub_image > "$STUB_DIR/before.img"
  stub_revision > "$STUB_DIR/before.rev"
}

# stub_update_flow <comp> <tag>：桩内复刻 dsh-update.sh 决策分支（login → pull → push →
# set image → rollout status → 健康门 → state 留痕）；不接触真实集群。
stub_update_flow() {
  local comp=$1 tag=$2
  comp_info "$comp" || return 2
  local src="$ACR/$ACR_NS/$ACR_REPO:$tag"
  local dst="$REG/$LOCAL_REPO:$tag"

  # 登录（变更前失败：现场未动，不 undo）
  if ! echo "stub-pass" | docker login --username stub-user --password-stdin "$ACR" >/dev/null 2>&1; then
    state_record_failure "$comp" "$tag" "acr login failed"
    return 1
  fi
  # 拉取（变更前失败：现场未动，不 undo）
  if ! docker pull "$src"; then
    state_record_failure "$comp" "$tag" "docker pull failed: $src"
    return 3
  fi
  docker tag "$src" "$dst"
  if ! docker push "$dst" >/dev/null 2>&1; then
    state_record_failure "$comp" "$tag" "push to 30002 failed: $dst"
    return 4
  fi

  # 下发新模板（桩内记录；rollout-timeout 模式模型进入未就绪）
  kubectl -n "$NAMESPACE" set image deployment/"$DEPLOY" "$MAIN_CTR=$dst"
  if ! kubectl -n "$NAMESPACE" rollout status deployment/"$DEPLOY" \
      --timeout="${STUB_ROLLOUT_TIMEOUT:-300s}"; then
    kubectl -n "$NAMESPACE" rollout undo deployment/"$DEPLOY" || true
    state_record_failure "$comp" "$tag" "rollout status timeout"
    return 5
  fi
  if ! health_of "$comp"; then
    kubectl -n "$NAMESPACE" rollout undo deployment/"$DEPLOY" || true
    state_record_failure "$comp" "$tag" "health gate not 200 after retries"
    return 6
  fi
  state_record_success "$comp" "$tag"
  return 0
}

# stub_assert_evidence <comp> [no|yes]：失败轮三份证据——lastResult=failed、Pod 未被替换；
#   no=变更前失败分支，还要求桩日志里没有任何变更命令。
stub_assert_evidence() {
  local comp=$1 changed=${2:-no}
  local res img rev
  res=$(stub_last_result)
  img=$(stub_image); rev=$(stub_revision)
  if [ "$res" != "failed" ]; then
    echo "FAIL[$comp]: lastResult=$res（期望 failed）" >&2; return 1
  fi
  if [ "$img" != "$(cat "$STUB_DIR/before.img")" ]; then
    echo "FAIL[$comp]: Pod 镜像被替换 $(cat "$STUB_DIR/before.img") -> $img" >&2; return 1
  fi
  if [ "$rev" != "$(cat "$STUB_DIR/before.rev")" ]; then
    echo "FAIL[$comp]: Revision 被替换 $(cat "$STUB_DIR/before.rev") -> $rev" >&2; return 1
  fi
  if [ "$changed" = "no" ] && grep -Eq 'set image|rollout undo|rollout restart' "$STUB_DIR/kubectl.log" 2>/dev/null; then
    echo "FAIL[$comp]: 变更前失败分支发出了变更命令：" >&2
    cat "$STUB_DIR/kubectl.log" >&2
    return 1
  fi
  echo "OK[$comp]: lastResult=failed；Pod 未被替换（image=$img rev=$rev）"
}

# stub_assert_healed <comp>：自愈轮证据——lastResult=ok、镜像保持基线
stub_assert_healed() {
  local comp=$1 res img
  res=$(stub_last_result); img=$(stub_image)
  if [ "$res" != "ok" ]; then
    echo "FAIL[$comp]: 自愈后 lastResult=$res（期望 ok）" >&2; return 1
  fi
  if [ "$img" != "$(cat "$STUB_DIR/before.img")" ]; then
    echo "FAIL[$comp]: 自愈后镜像变化 -> $img" >&2; return 1
  fi
  echo "OK[$comp]: 下一轮自愈 lastResult=ok；镜像保持 $img"
}
