#!/usr/bin/env bash
# ============================================================================
# ！！非 CI 产出、仅测试用 ！！
#
# B33-W0-A 退路脚本：门户（LibreChat 二开）镜像的 ARM64 原生构建。
#
# 为什么存在：portal 源码不在本仓（`packages/portal/librechat` 不存在），
#   `deploy/docker/portal.Dockerfile` 只是主仓视角的历史副本，本仓 CI 无法独立构建门户；
#   ACR 上 `dsh-agent/portal` 全部 tag（v1/v2/v3/v4/v6）实测只有 linux/amd64 + buildx 证明附件，
#   没有任何 arm64 清单（B32 ARM64 真机预检取证）。门户仓流水线补 `--platform linux/amd64,linux/arm64`
#   出 v7 才是正解；在那之前，用本脚本在 ARM64 机上**原生**构建一个仅供测试的镜像顶上。
#
# 硬边界（任何一条不满足就退出，不降级）：
#   1) 必须 ARM64 本机（aarch64/arm64）且 docker server 架构同为 arm64 —— **不用 QEMU/binfmt 模拟**；
#   2) 产物只推 `<registry>/<namespace>/portal-test:<tag>-arm64-test`，绝不覆盖 `portal` 正式仓库；
#   3) 脚本头与本脚本输出都会打印「非 CI 产出、仅测试用」；回执引用必须带这句；
#   4) 不改门户仓任何文件、不提交、不 tag 门户仓。
#
# 用法（ARM64 目标机上，需 docker 可用）：
#   bash deploy/docker/build-portal-arm64.sh --src /root/librechat-dsh
#   bash deploy/docker/build-portal-arm64.sh --src /root/librechat-dsh --tag v7-rc1
#   bash deploy/docker/build-portal-arm64.sh --src /root/librechat-dsh --no-push   # 只本地构建
#
# 凭据：~/.dsh-secrets/acr.env 的 ACR_USERNAME / ACR_PASSWORD（600，不入库）。
#   可选 ACR_REGISTRY（缺省用 DEFAULT_ACR_HOST，与 deploy/releases/latest.yaml 的 registry.host 同口径）。
#
# 判据：
#   `docker image inspect` 的 Architecture=arm64、Os=linux；
#   推完后 `docker buildx imagetools inspect <image>` 的单一平台为 linux/arm64；
#   集群内 `crictl inspecti <image>` 的 architecture 同为 arm64（部署侧判据）。
# ============================================================================
# 非 CI 产出、仅测试用
set -euo pipefail

DEFAULT_ACR_HOST="crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com"
ACR_ENV="${DSH_ACR_ENV:-$HOME/.dsh-secrets/acr.env}"
IMAGE_REPO="portal-test"          # 只允许测试仓库名，见硬边界 2
TAG_SUFFIX="-arm64-test"

SRC=""
TAG=""
REGISTRY=""
NAMESPACE="dsh-agent"
DOCKERFILE=""
PUSH=1
FORCE=0

die() { echo "ERR: $*" >&2; exit 1; }
log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --src) [ $# -ge 2 ] || die "--src 需要参数"; SRC="$2"; shift 2 ;;
    --tag) [ $# -ge 2 ] || die "--tag 需要参数"; TAG="$2"; shift 2 ;;
    --registry) [ $# -ge 2 ] || die "--registry 需要参数"; REGISTRY="$2"; shift 2 ;;
    --namespace) [ $# -ge 2 ] || die "--namespace 需要参数"; NAMESPACE="$2"; shift 2 ;;
    --dockerfile) [ $# -ge 2 ] || die "--dockerfile 需要参数"; DOCKERFILE="$2"; shift 2 ;;
    --no-push) PUSH=0; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '1,40p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "未知参数 $1（见 --help）" ;;
  esac
done

echo "=============================================================="
echo " 非 CI 产出、仅测试用（B33-W0-A）"
echo " 产物仓库：${IMAGE_REPO}，tag 后缀 ${TAG_SUFFIX}；不得用于发布"
echo "=============================================================="

# ---------- 1. 必须是 ARM64 本机原生 ----------
ARCH=$(uname -m)
case "$ARCH" in aarch64|arm64) : ;; *) die "宿主不是 ARM64（$ARCH）；本脚本禁止 QEMU 交叉构建" ;; esac
command -v docker >/dev/null 2>&1 || die "docker 不存在"
docker info >/dev/null 2>&1 || die "docker daemon 不可用（检查 systemctl status docker / containerd）"
SERVER_ARCH=$(docker version --format '{{.Server.Arch}}' 2>/dev/null || echo unknown)
[ "$SERVER_ARCH" = "arm64" ] || die "docker server 架构是 $SERVER_ARCH，不是 arm64"
log "宿主 $(uname -m) / docker server $SERVER_ARCH —— 原生构建，未使用 --platform"

# ---------- 2. 源码与 Dockerfile ----------
[ -n "$SRC" ] || die "必须给 --src（门户仓工作树路径，如 /root/librechat-dsh）"
[ -d "$SRC" ] || die "--src 目录不存在：$SRC"
if [ -z "$DOCKERFILE" ]; then
  for cand in "deploy/docker/portal.Dockerfile" "Dockerfile" "docker/Dockerfile"; do
    if [ -f "$SRC/$cand" ]; then DOCKERFILE="$SRC/$cand"; break; fi
  done
fi
[ -n "$DOCKERFILE" ] && [ -f "$DOCKERFILE" ] || die "找不到 Dockerfile（试过 deploy/docker/portal.Dockerfile / Dockerfile / docker/Dockerfile，可用 --dockerfile 指定）"
log "src=$SRC"
log "dockerfile=$DOCKERFILE"

# ---------- 3. tag ----------
if [ -z "$TAG" ]; then
  if git -C "$SRC" rev-parse --short=8 HEAD >/dev/null 2>&1; then
    TAG=$(git -C "$SRC" rev-parse --short=8 HEAD)
  else
    TAG=$(date +%Y%m%d%H%M)
  fi
fi

# ---------- 4. 凭据 ----------
[ -f "$ACR_ENV" ] || die "缺 $ACR_ENV（600，含 ACR_USERNAME / ACR_PASSWORD）"
kv() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ACR_ENV" | tail -n1 | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }
ACR_USERNAME=$(kv ACR_USERNAME)
ACR_PASSWORD=$(kv ACR_PASSWORD)
[ -n "$ACR_USERNAME" ] && [ -n "$ACR_PASSWORD" ] || die "$ACR_ENV 缺 ACR_USERNAME / ACR_PASSWORD"
[ -n "$REGISTRY" ] || REGISTRY=$(kv ACR_REGISTRY)
REGISTRY="${REGISTRY:-$DEFAULT_ACR_HOST}"

IMAGE="${REGISTRY}/${NAMESPACE}/${IMAGE_REPO}:${TAG}${TAG_SUFFIX}"
log "image=$IMAGE"

# 只允许测试仓库名（防止把正式 portal 仓库误覆盖）
case "$IMAGE" in
  */"${IMAGE_REPO}":*) : ;;
  *) die "镜像名不在 ${IMAGE_REPO} 仓库：$IMAGE（硬边界 2）" ;;
esac
case "$IMAGE" in
  *"${TAG_SUFFIX}") : ;;
  *) die "镜像 tag 缺 ${TAG_SUFFIX} 后缀：$IMAGE（硬边界 2）" ;;
esac

# ---------- 5. 已存在同名 tag 时默认拒绝 ----------
if [ "$PUSH" = "1" ] && command -v docker >/dev/null 2>&1; then
  if docker buildx imagetools inspect "$IMAGE" >/dev/null 2>&1; then
    if [ "$FORCE" = "1" ]; then
      log "WARN 远端已存在 $IMAGE，--force 指定覆盖"
    else
      die "远端已存在 $IMAGE；换 --tag 或显式 --force（测试产物不做静默覆盖）"
    fi
  fi
fi

# ---------- 6. 构建（原生单架构）----------
log "构建中（DOCKER_BUILDKIT=1，无 --platform）..."
DOCKER_BUILDKIT=1 docker build -f "$DOCKERFILE" -t "$IMAGE" "$SRC"

PLAT=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$IMAGE")
log "本地镜像平台：$PLAT"
[ "$PLAT" = "linux/arm64" ] || die "产物平台是 $PLAT，不是 linux/arm64 —— 拒绝继续"

# ---------- 7. 推送 ----------
if [ "$PUSH" = "1" ]; then
  log "docker login $REGISTRY（口令走 stdin，不落 shell 历史）"
  printf '%s' "$ACR_PASSWORD" | docker login "$REGISTRY" -u "$ACR_USERNAME" --password-stdin >/dev/null
  docker push "$IMAGE"
  DIGEST_LINE=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE" | grep "@sha256:" | head -n1 || true)
  [ -n "$DIGEST_LINE" ] && log "digest: $DIGEST_LINE" || log "WARN 取不到 RepoDigest（push 输出为准）"
  if command -v docker >/dev/null 2>&1; then
    log "远端平台核验："
    docker buildx imagetools inspect "$IMAGE" 2>/dev/null | sed -n '1,12p' || log "WARN imagetools inspect 不可用，改在部署机 crictl inspecti 复核"
  fi
  log "docker logout $REGISTRY"
  docker logout "$REGISTRY" >/dev/null 2>&1 || true
else
  log "SKIP push（--no-push）；本地镜像：$IMAGE"
fi

echo
echo "非 CI 产出、仅测试用 —— 不得写入 deploy/releases/latest.yaml，不得作为 batch-33 发布镜像。"
echo "部署引用示例（overlay/envsubst 覆盖 portal 镜像）："
echo "  ${IMAGE}"
