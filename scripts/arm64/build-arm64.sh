#!/usr/bin/env bash
# ARM64 构建链路验证（Phase 0 · 任务六）
#
# 前提：x86 宿主 + docker + buildx + QEMU(binfmt)。
# 边界：本机是 x86，arm64 镜像只做"构建 + inspect + save 导出"验证，
#       **不在本机真跑**；真机运行验证留到 Phase 1 内网（鲲鹏920）部署时完成。
#
# 用法：
#   ./build-arm64.sh all          # 全流程：准备 builder → 构建骨架 → 拉取多架构镜像 → 校验导出
#   ./build-arm64.sh builder      # 只准备 buildx + QEMU
#   ./build-arm64.sh skeleton     # 构建 platform-core 骨架镜像（arm64）
#   ./build-arm64.sh pull         # 拉取 mongo:7 / librechat 官方多架构镜像并导出
#   ./build-arm64.sh verify       # 校验镜像架构标注与 tar 产物
#
# 所有地址/标签来自环境变量，不写死：
#   REGISTRY_PREFIX  默认空；生产为 192.168.11.50:30090/weknora
#   IMAGE_TAG        默认 phase0-arm64
#   OUT_DIR          默认 ./out/arm64
#   MONGO_IMAGE      默认 mongo:7
#   LIBRECHAT_IMAGE  默认 ghcr.io/danny-avila/librechat:latest
set -euo pipefail

PLATFORM="linux/arm64"
IMAGE_TAG="${IMAGE_TAG:-phase0-arm64}"
OUT_DIR="${OUT_DIR:-$(pwd)/out/arm64}"
REGISTRY_PREFIX="${REGISTRY_PREFIX:-}"
MONGO_IMAGE="${MONGO_IMAGE:-mongo:7}"
LIBRECHAT_IMAGE="${LIBRECHAT_IMAGE:-ghcr.io/danny-avila/librechat:latest}"
BUILDER_NAME="dsh-arm64-builder"
SKELETON_IMAGE="${REGISTRY_PREFIX:+$REGISTRY_PREFIX/}dsh-platform-core:$IMAGE_TAG"

log() { printf '\n=== %s ===\n' "$1"; }

prepare_builder() {
  log "准备 buildx builder + QEMU"
  docker run --privileged --rm tonistiigi/binfmt --install arm64
  if ! docker buildx inspect "$BUILDER_NAME" >/dev/null 2>&1; then
    docker buildx create --name "$BUILDER_NAME" --driver docker-container --use
  else
    docker buildx use "$BUILDER_NAME"
  fi
  docker buildx inspect --bootstrap
  docker buildx ls
}

build_skeleton() {
  log "构建骨架镜像 $SKELETON_IMAGE ($PLATFORM)"
  local repo_root
  repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  docker buildx build \
    --platform "$PLATFORM" \
    --tag "$SKELETON_IMAGE" \
    --file "$repo_root/packages/platform-core/Dockerfile" \
    --load \
    "$repo_root"
  docker image inspect "$SKELETON_IMAGE" --format '{{.Id}} {{.Os}}/{{.Architecture}}'
}

pull_multiarch() {
  log "拉取 multi-arch 官方镜像（arm64 变体）"
  mkdir -p "$OUT_DIR"
  for img in "$MONGO_IMAGE" "$LIBRECHAT_IMAGE"; do
    echo "--- $img ---"
    docker pull --platform "$PLATFORM" "$img"
  done
}

verify() {
  log "校验架构标注与导出"
  mkdir -p "$OUT_DIR"
  local fail=0
  for img in "$SKELETON_IMAGE" "$MONGO_IMAGE" "$LIBRECHAT_IMAGE"; do
    if ! docker image inspect "$img" >/dev/null 2>&1; then
      echo "MISSING  $img"
      fail=1
      continue
    fi
    local arch
    arch=$(docker image inspect "$img" --format '{{.Architecture}}')
    local name
    name=$(echo "$img" | tr '/:' '__')
    echo "IMAGE $img arch=$arch"
    if [ "$(echo "$arch" | tr 'A-Z' 'a-z')" != "arm64" ]; then
      echo "  !! 架构不是 arm64（可能拉到了多架构 index 的默认平台）"
      fail=1
    fi
    docker save "$img" -o "$OUT_DIR/$name.tar"
    echo "  saved => $OUT_DIR/$name.tar ($(du -h "$OUT_DIR/$name.tar" | cut -f1))"
  done
  echo
  echo "说明：以上仅验证构建/导出链路，arm64 镜像未在本 x86 机器上运行。"
  return "$fail"
}

case "${1:-all}" in
  builder) prepare_builder ;;
  skeleton) build_skeleton ;;
  pull) pull_multiarch ;;
  verify) verify ;;
  all)
    prepare_builder
    build_skeleton
    pull_multiarch
    verify
    ;;
  *)
    echo "unknown action: $1" >&2
    exit 2
    ;;
esac
