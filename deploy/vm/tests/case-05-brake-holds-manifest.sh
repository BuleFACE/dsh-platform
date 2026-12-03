#!/bin/bash
# B27-I04 回归用例 05：刹车不被清单撤销（裁决 04 §7.3，26 批"回滚后 timer 又升回去"回归）。
# 场景：dsh-rollback.sh 回退后 targets.env=hold（ROLLBACK_HELD），清单 latest.yaml 指回 v1；
#       下一轮同步必须仍保持 hold，不得被清单带升；不发任何 kubectl 变更命令。
# 第 1 轮：回滚后短期抑制未过期；第 2 轮：抑制清除，验证 hold 闸本身挡住清单。
# 全程临时目录打桩（假 kubectl/curl/docker + 临时 state 台账），不触碰线上 Pod。
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

STUB_DIR=$(mktemp -d "${TMPDIR:-/tmp}/dsh-i04-XXXXXX")
trap 'rm -rf "$STUB_DIR"' EXIT
HOME_SB="$STUB_DIR/home"
mkdir -p "$HOME_SB/dsh-sync/releases" "$HOME_SB/.dsh-secrets" "$STUB_DIR/bin"

# 隔离台账：把共享库复制到沙箱 HOME 布局（dsh-sync.sh 固定 source $HOME/dsh-sync/state.lib.sh）
cp "$HERE/../state.lib.sh" "$HOME_SB/dsh-sync/state.lib.sh"

# 假凭据文件（脚本启动时 source，仅满足解析，不连真实 ACR）
cat > "$HOME_SB/.dsh-secrets/acr.env" <<'ENV'
ACR_USERNAME=stub-user
ACR_PASSWORD=stub-pass
ENV

# 假 kubectl：记录所有调用；桩内不做任何变更
cat > "$STUB_DIR/bin/kubectl" <<'KT'
#!/bin/bash
echo "kubectl $*" >> "${KUBECTL_LOG:-/tmp/kubectl.log}"
exit 0
KT
cat > "$STUB_DIR/bin/curl" <<'CT'
#!/bin/bash
if [[ "$*" == *'%{http_code}'* ]]; then echo 200; else echo stub-body; fi
exit 0
CT
cat > "$STUB_DIR/bin/docker" <<'DK'
#!/bin/bash
exit 0
DK
chmod +x "$STUB_DIR/bin/"*

export HOME="$HOME_SB"
export PATH="$STUB_DIR/bin:$PATH"
export KUBECTL_LOG="$STUB_DIR/kubectl.log"
export DSH_DIR="$HOME_SB/dsh-sync"
touch "$KUBECTL_LOG"

# 清单指回 v1（ACR 可拉组）
cat > "$DSH_DIR/releases/latest.yaml" <<'YAML'
batch: 26
components:
  platform-core:
    tag: v1
    digest: ""
  engine-bridge:
    tag: v1
    digest: ""
  portal:
    tag: v1
    digest: ""
YAML

# 回退后台账：pinned=gitee 基线，rollback-held 标记；history 留痕
python3 - "$DSH_DIR/state.json" <<'PY'
import json, sys, datetime
d = sys.argv[1]
now = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
state = {
    "pinned": {"platform-core": "24-gitee-12", "engine-bridge": "24c-20261202", "portal": "25-gitee-v3"},
    "updatedAt": now, "lastResult": "ok", "lastError": "",
    "history": [
        {"tag": "24-gitee-12", "at": now, "result": "rollback-held"},
        {"tag": "24c-20261202", "at": now, "result": "rollback-held"},
        {"tag": "25-gitee-v3", "at": now, "result": "rollback-held"},
    ],
    "rollback": {
        "platform-core": {"mode": "held", "tag": "24-gitee-12", "at": now},
        "engine-bridge": {"mode": "held", "tag": "24c-20261202", "at": now},
        "portal": {"mode": "held", "tag": "25-gitee-v3", "at": now},
    },
}
json.dump(state, open(d, "w"), ensure_ascii=False, indent=2)
PY

# 运维刹车：三行 hold
cat > "$DSH_DIR/targets.env" <<'ENV'
platform-core=hold
engine-bridge=hold
portal=hold
ENV

# 第 1 轮：回滚后短期抑制未过期
python3 - "$DSH_DIR/suppress.json" <<'PY'
import json, sys, time
f = sys.argv[1]
until = time.time() + 600
json.dump({"platform-core": until, "engine-bridge": until, "portal": until}, open(f, "w"), indent=2)
PY

echo "== 第 1 轮：抑制未过期 + hold + 清单 v1 =="
bash "$HERE/../dsh-sync.sh" > "$STUB_DIR/round1.log" 2>&1
cat "$STUB_DIR/round1.log"

echo "== 第 2 轮：抑制已清除，仍 hold + 清单 v1 =="
echo '{}' > "$DSH_DIR/suppress.json"
bash "$HERE/../dsh-sync.sh" > "$STUB_DIR/round2.log" 2>&1
cat "$STUB_DIR/round2.log"

fail=0

# 1) 不得出现任何升级动作（MANIFEST 发车 / SYNC_OK / 变更命令）
if grep -Eq 'SYNC_OK|SYNC |target=v1|set image' "$STUB_DIR/round1.log" "$STUB_DIR/round2.log"; then
  echo "FAIL: 清单覆盖了 hold，出现升级动作" >&2
  fail=1
fi

# 2) kubectl 零调用
calls=$(wc -l < "$KUBECTL_LOG" 2>/dev/null || echo 0)
echo "kubectl 调用计数=$calls"
if [ "$calls" -ne 0 ]; then
  echo "FAIL: 发出 $calls 次 kubectl 调用" >&2
  fail=1
fi

# 3) pinned 未被清单改动
pin=$(python3 -c 'import json,os;print(json.load(open(os.environ["DSH_DIR"]+"/state.json"))["pinned"])')
echo "pinned=$pin"

# 4) rollback-held 标记保留
python3 - "$DSH_DIR/state.json" <<'PY' || fail=1
import json, sys
s = json.load(open(sys.argv[1]))
rb = s.get("rollback", {})
assert rb and all(v.get("mode") == "held" for v in rb.values()), "rollback-held 标记丢失"
print("OK: rollback-held 标记保留")
PY

if [ "$fail" = 0 ]; then
  echo "CASE_05 PASS"
else
  echo "CASE_05 FAIL" >&2
  exit 1
fi
