#!/usr/bin/env bash
# B31-I09b-1 真机周期一键跑（判据 1–5）。在测试机 192.168.66.10 上执行：
#   bash deploy/k8s/b31/run-i09b-1.sh
# 原始输出同时落 /tmp/i09b-1-evidence/（默认），便于回执贴原文。
#
# 纪律：
#   - 只在 dsh-b31 内动作；不碰 dsh23 / dsh-b30 / matrix-* / mm-* / b30-pg
#   - 第一次失败即停（FAIL 行 + 原始报错），不逐轮试错
#   - 不打印任何凭据明文（token / 口令只在 env 里用）
set -uo pipefail

NS=dsh-b31
DIR=$(cd "$(dirname "$0")" && pwd)
OUT=${OUT:-/tmp/i09b-1-evidence}
mkdir -p "$OUT"
LOG="$OUT/run.log"
: > "$LOG"

say() { echo "$@" | tee -a "$LOG"; }
die() { say "FAIL $*"; exit 1; }
run() { echo "\$ $*" >> "$LOG"; "$@" 2>&1 | tee -a "$LOG"; return "${PIPESTATUS[0]}"; }

say "########## 0. 前置 ##########"
df -h / | tail -1 | tee -a "$LOG"
kubectl version 2>&1 | tail -2 | tee -a "$LOG"

########## 0b. 镜像运行期依赖预检（首跑教训：yaml 只在 devDeps，镜像里没有） ##########
say ""
say "########## 0b. 镜像运行期依赖预检 ##########"
IMG=$(grep -oE 'crpi-[^ "]+engine-bridge-test:[^ "]+' "$DIR/20-engine-b31.yaml" | head -1)
[ -n "$IMG" ] || die "清单里没找到 engine-bridge-test 镜像引用"
# 新构建出的镜像 tag 与清单声明不同时，用 DSH_ENGINE_IMAGE 覆盖，避免为换 tag 再推一次清单：
#   DSH_ENGINE_IMAGE=<...>:b30-xxxxxxx bash run-i09b-1.sh
if [ -n "${DSH_ENGINE_IMAGE:-}" ]; then
  say "IMG 按环境变量覆盖：$DSH_ENGINE_IMAGE（清单声明 $IMG）"
  IMG="$DSH_ENGINE_IMAGE"
fi
say "IMG=$IMG"
if ! docker image inspect "$IMG" >/dev/null 2>&1; then
  say "本地无该镜像，尝试拉取"
  ( set -a; . "$HOME/.dsh-secrets/acr.env"; set +a
    docker login crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com \
      -u "$ACR_USERNAME" -p "$ACR_PASSWORD" >/dev/null 2>&1
    docker pull "$IMG" ) 2>&1 | tee -a "$LOG" || die "pull $IMG 失败"
fi
MISSING=""
for m in nats yaml @dsh/shared; do
  docker run --rm --entrypoint ls "$IMG" "/app/node_modules/$m" >/dev/null 2>&1 || MISSING="$MISSING $m"
done
if [ -n "$MISSING" ]; then
  say "镜像缺运行期依赖:$MISSING"
  say "根因：pnpm deploy --prod 裁掉 devDependencies，被顶层 import 的包必须在 dependencies"
  die "镜像依赖不完整，先重建镜像再跑（本脚本不判失败归因给环境）"
fi
say "deps ok: nats yaml @dsh/shared"

########## 1. 命名空间 ##########
say ""
say "########## 1. 命名空间 ##########"
kubectl apply -f "$DIR/00-namespace.yaml" 2>&1 | tee -a "$LOG" || die "namespace"
kubectl get ns "$NS" 2>&1 | tee -a "$LOG" || die "get-ns"

########## 2. 仓库拉取凭据 ##########
say ""
say "########## 2. acr-pull ##########"
set -a; . "$HOME/.dsh-secrets/acr.env"; set +a
kubectl -n "$NS" delete secret acr-pull --ignore-not-found 2>&1 | tee -a "$LOG" >/dev/null
kubectl -n "$NS" create secret docker-registry acr-pull \
  --docker-server=crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com \
  --docker-username="$ACR_USERNAME" --docker-password="$ACR_PASSWORD" 2>&1 | tee -a "$LOG" \
  || die "acr-pull"

########## 3. 业务 Secret（命令注入，不用 CHANGE_ME 占位文件） ##########
say ""
say "########## 3. 业务 Secret ##########"
set -a; . "$HOME/.dsh-secrets/gitea.env"; set +a
G=http://127.0.0.1:3300
TOK=$(curl -s -u "$GITEA_ADMIN_USER:$GITEA_ADMIN_PASSWORD" -X POST "$G/api/v1/users/dsh-user-1/tokens" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"b31-i09b-$(date +%s)\",\"scopes\":[\"read:repository\"]}" \
  | python3 -c "import sys,json;print(json.load(sys.stdin).get('sha1',''))")
[ "${#TOK}" -eq 40 ] || die "gitea-token 生成失败（长度 ${#TOK}）"
say "gitea access token: len=${#TOK}（值不打印）"
INTERNAL_TOKEN=$(openssl rand -hex 24)

kubectl -n "$NS" delete secret dsh-b31-tokens gitea-config dsh-echo ark-creds --ignore-not-found >/dev/null 2>&1
kubectl -n "$NS" create secret generic dsh-b31-tokens --from-literal=INTERNAL_TOKEN="$INTERNAL_TOKEN" 2>&1 | tee -a "$LOG" || die "secret-tokens"
kubectl -n "$NS" create secret generic gitea-config --from-literal=DSH_GITEA_TOKEN="$TOK" 2>&1 | tee -a "$LOG" || die "secret-gitea"
kubectl -n "$NS" create secret generic dsh-echo --from-literal=DSH_ECHO_CREDENTIAL="s3cr3t-echo-123" 2>&1 | tee -a "$LOG" || die "secret-echo"
kubectl -n "$NS" create secret generic ark-creds --from-literal=ARK_KEY=unused --from-literal=ARK_UPSTREAM=unused 2>&1 | tee -a "$LOG" || die "secret-ark"

########## 4. 服务端语义校验 + apply ##########
say ""
say "########## 4. dry-run=server + apply ##########"
kubectl apply -f "$DIR/20-engine-b31.yaml" --dry-run=server 2>&1 | tee -a "$LOG" || die "dry-run-server"
kubectl apply -f "$DIR/20-engine-b31.yaml" 2>&1 | tee -a "$LOG" || die "apply"
if [ -n "${DSH_ENGINE_IMAGE:-}" ]; then
  kubectl -n "$NS" set image deploy/engine-b31 engine-bridge="$IMG" 2>&1 | tee -a "$LOG" || die "set-image"
fi

# 等 Pod 真正可用：phase=Running 且 engine-bridge ready=true；
# 一旦命中 CrashLoopBackOff 系 reason，立刻打日志并失败（首跑教训：旧逻辑见 Running 就往下走，
# 结果在崩溃容器上白跑三轮 exec，全部 unable to upgrade connection）。
wait_running() {
  local old="${1:-}" i pod phase reason ready tstate trestarts initfail
  pod=""
  for i in $(seq 1 60); do
    pod=$(kubectl -n "$NS" get pod -l app=engine-b31 --sort-by=.metadata.creationTimestamp -o name 2>/dev/null | tail -1 | cut -d/ -f2)
    if [ -z "$pod" ]; then say "wait[$i] pod=none"; sleep 5; continue; fi
    if [ -n "$old" ] && [ "$pod" = "$old" ]; then say "wait[$i] 旧 Pod $old 仍在"; sleep 5; continue; fi
    phase=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{.status.phase}' 2>/dev/null || true)
    reason=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{.status.containerStatuses[?(@.name=="engine-bridge")].state.waiting.reason}' 2>/dev/null || true)
    tstate=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{.status.containerStatuses[?(@.name=="engine-bridge")].state.terminated.reason}' 2>/dev/null || true)
    trestarts=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{.status.containerStatuses[?(@.name=="engine-bridge")].restartCount}' 2>/dev/null || true)
    ready=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{.status.containerStatuses[?(@.name=="engine-bridge")].ready}' 2>/dev/null || true)
    say "wait[$i] pod=$pod phase=${phase:-none} bridge_ready=${ready:-none} reason=${reason:-none} term=${tstate:-none} restarts=${trestarts:-0}"
    case "${reason:-}" in
      CrashLoopBackOff|RunContainerError|CreateContainerConfigError|CreateContainerError|ImagePullBackOff|ErrImagePull)
        kubectl -n "$NS" logs "$pod" -c engine-bridge --tail=30 2>&1 | tee -a "$LOG"
        POD="$pod"
        die "engine-bridge 起不来（waiting.reason=$reason），见上方容器日志" ;;
    esac
    # 第二跑教训：容器崩完停在 Terminated(Error) 时 waiting.reason 是空的，旧逻辑会白等 300s。
    # 现在只要看到 Terminated 的非正常 reason、或重启已达 3 次，立刻打日志并失败。
    case "${tstate:-}" in
      Error|OOMKilled|ContainerCannotRun|StartError|Completed)
        kubectl -n "$NS" logs "$pod" -c engine-bridge --previous --tail=40 2>&1 | tee -a "$LOG"
        POD="$pod"
        die "engine-bridge 已终止（terminated.reason=$tstate），见上方容器日志" ;;
    esac
    initfail=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{range .status.initContainerStatuses[*]}{.name}:{.state.terminated.reason}:{.state.waiting.reason}{";"}{end}' 2>/dev/null || true)
    if printf '%s' "${initfail:-}" | grep -qE 'Error|BackOff|ErrImagePull|CreateContainerError'; then
      kubectl -n "$NS" describe pod "$pod" 2>&1 | tail -20 | tee -a "$LOG"
      POD="$pod"
      die "initContainer 失败：$initfail" ;;
    fi
    if [ "${trestarts:-0}" -ge 3 ] 2>/dev/null; then
      kubectl -n "$NS" logs "$pod" -c engine-bridge --tail=40 2>&1 | tee -a "$LOG"
      POD="$pod"
      die "engine-bridge 重启 ${trestarts} 次仍不 ready，判为崩溃循环" ;;
    fi
    if [ "${phase:-}" = "Running" ] && [ "${ready:-}" = "true" ]; then
      say "containers: $(kubectl -n "$NS" get pod "$pod" -o jsonpath='{range .status.containerStatuses[*]}{.name}={.ready} {end}' 2>/dev/null)"
      POD="$pod"; return 0
    fi
    sleep 5
  done
  POD="$pod"
  kubectl -n "$NS" describe pod "$pod" --tail=40 2>&1 | tee -a "$LOG"
  return 1
}

POD=""
wait_running "" || die "首个 Pod 300s 内未到 Running+ready"
kubectl -n "$NS" get pod "$POD" -o wide 2>&1 | tee -a "$LOG"
kubectl -n "$NS" get pod "$POD" -o jsonpath='{range .status.containerStatuses[*]}{.name}{" ready="}{.ready}{"\n"}{end}' 2>&1 | tee -a "$LOG"

########## 判据 1–3（首个 Pod） ##########
cycle() {
  local tag="$1"
  say ""
  say "########## $tag · 判据 1：起会话 + 一发 turn（触发 I06 物化） ##########"
  kubectl -n "$NS" exec "$POD" -c engine-bridge -- env TOK="$INTERNAL_TOKEN" node -e '
    const t = process.env.TOK, b = "http://127.0.0.1:8100";
    const H = { "content-type": "application/json", "x-internal-token": t };
    (async () => {
      const r1 = await fetch(b + "/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ sessionId: "i09b-1" }) });
      console.log("sessions", r1.status, await r1.text());
      const r2 = await fetch(b + "/v1/sessions/i09b-1/turns", { method: "POST", headers: H, body: JSON.stringify({ input: "hi" }) });
      console.log("turns", r2.status, (await r2.text()).slice(0, 600));
    })().catch((e) => { console.error("EXEC_ERR", e && e.message); process.exit(1); });
  ' 2>&1 | tee -a "$LOG"
  say "--- 等 8s 让物化 / 子进程起来 ---"
  sleep 8

  say "########## $tag · 判据 2：home 内容 + 凭据 600 ##########"
  kubectl -n "$NS" exec "$POD" -c engine-bridge -- sh -c '
    echo "--- /app-dsh-home ---"; ls -la /app-dsh-home
    echo "--- profiles ---"; ls -la /app-dsh-home/profiles 2>&1; ls -la /app-dsh-home/profiles/sdk 2>&1
    echo "--- credentials ---"; ls -l /app-dsh-home/.credentials.yaml 2>&1; cat /app-dsh-home/.credentials.yaml 2>&1
  ' 2>&1 | tee -a "$LOG"

  say "########## $tag · 判据 3：mcp-fake 收到的 Authorization ##########"
  kubectl -n "$NS" logs "$POD" -c mcp-fake 2>&1 | tee -a "$LOG"
  say "--- bridge 日志尾部 ---"
  kubectl -n "$NS" logs "$POD" -c engine-bridge --tail=40 2>&1 | tee -a "$LOG"
}

cycle "首个 Pod"

########## 判据 4：删 Pod 重建 ##########
say ""
say "########## 判据 4：delete pod（emptyDir 随之销毁） ##########"
OLD_POD="$POD"
kubectl -n "$NS" delete pod "$OLD_POD" --wait=true 2>&1 | tee -a "$LOG" || die "delete-pod"

POD=""
wait_running "$OLD_POD" || die "重建后 300s 内未到 Running+ready"
[ "$POD" != "$OLD_POD" ] || die "重建未产生新 Pod"
kubectl -n "$NS" get pod "$POD" -o wide 2>&1 | tee -a "$LOG"

say ""
say "########## 判据 4 附：重建后 home 应为空（emptyDir） → 先取证 ##########"
kubectl -n "$NS" exec "$POD" -c engine-bridge -- sh -c 'ls -la /app-dsh-home; echo "--- credentials 应不存在 ---"; ls -l /app-dsh-home/.credentials.yaml 2>&1' 2>&1 | tee -a "$LOG"

########## 判据 5：重建后重放 ##########
cycle "重建后的 Pod"

say ""
say "########## 汇总 ##########"
say "首个 Pod：$OLD_POD"
say "新 Pod  ：$POD"
say "证据目录：$OUT（run.log）"
grep -c 'Authorization=Bearer' "$LOG" | sed 's/^/Bearer 命中行数: /' | tee -a "$LOG"
