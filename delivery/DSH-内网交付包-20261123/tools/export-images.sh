#!/usr/bin/env bash
# DSH-agent v2 镜像导出 / 导入脚本
# 用法：
#   ./export-images.sh pull   [清单文件] [输出目录]   # 联网机构建/拉取并 docker save
#   ./export-images.sh build  [输出目录]              # 本仓 4 个镜像 buildx arm64
#   ./export-images.sh load   [镜像目录]              # 内网侧 docker load
#   ./export-images.sh list   [清单文件]              # 打印将处理的镜像
#
# 约定：
#   - 每条镜像资清单格式：name:tag | 归属 | 说明    （'#' 开头为注释）
#   - 输出目录默认 /tmp/dsh-images
#   - 脚本不含任何具体仓库地址与凭据，全部由调用方通过环境变量提供

set -euo pipefail

LIST_FILE="${2:-$(dirname "$0")/images.list}"
OUT_DIR="${3:-/tmp/dsh-images}"

read_images() {
  grep -v '^\s*#' "$1" | grep -v '^\s*$' | awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/,"",$1); print $1}'
}

cmd_list() {
  echo "将处理以下镜像（来自 $LIST_FILE）："
  read_images "$LIST_FILE" | nl -w2 -s'. '
}

cmd_pull() {
  mkdir -p "$OUT_DIR"
  local ok=0 fail=0
  while read -r img; do
    echo "==> pull $img"
    if docker pull "$img"; then
      local f="${OUT_DIR}/$(echo "$img" | tr '/:' '__').tar"
      docker save "$img" -o "$f"
      echo "    saved: $f ($(du -h "$f" | cut -f1))"
      ok=$((ok+1))
    else
      echo "    !! pull failed: $img" >&2
      fail=$((fail+1))
    fi
  done < <(read_images "$LIST_FILE")
  echo "完成：成功 $ok，失败 $fail。目录：$OUT_DIR"
  [ "$fail" -eq 0 ] || exit 1
}

cmd_build() {
  mkdir -p "$OUT_DIR"
  local repo_root
  repo_root="$(cd "$(dirname "$0")/.." && pwd)"
  local P="${PLATFORM:-linux/arm64}"
  local REG="${NPM_REGISTRY:-https://registry.npmmirror.com}"

  echo "==> build dsh-engine ($P)"
  docker buildx build --platform "$P" \
    --build-arg NPM_REGISTRY="$REG" \
    -f "$repo_root/deploy/engine/Dockerfile" \
    -t dsh-engine:phase1-v1 --load "$repo_root"

  echo "==> build dsh-scheduler ($P)"
  docker buildx build --platform "$P" \
    --build-arg NPM_REGISTRY="$REG" \
    -f "$repo_root/deploy/scheduler/Dockerfile" \
    -t dsh-scheduler:phase1-v1 --load "$repo_root"

  echo "==> build warmpool-placeholder ($P)"
  docker buildx build --platform "$P" \
    -f "$repo_root/deploy/scheduler/placeholder/Dockerfile" \
    -t warmpool-placeholder:phase1-v1 --load "$repo_root/deploy/scheduler/placeholder"

  echo "==> build platform-core ($P)"
  docker buildx build --platform "$P" \
    --build-arg NPM_REGISTRY="$REG" \
    -f "$repo_root/packages/platform-core/Dockerfile" \
    -t platform-core:phase1-v1 --load "$repo_root"

  for img in dsh-engine:phase1-v1 dsh-scheduler:phase1-v1 warmpool-placeholder:phase1-v1 platform-core:phase1-v1; do
    local f="${OUT_DIR}/$(echo "$img" | tr '/:' '__').tar"
    docker save "$img" -o "$f"
    echo "saved: $f"
  done
  echo "完成。目录：$OUT_DIR"
}

cmd_load() {
  local dir="${2:-$OUT_DIR}"
  shopt -s nullglob
  local files=("$dir"/*.tar)
  if [ ${#files[@]} -eq 0 ]; then echo "目录下没有 .tar 镜像：$dir" >&2; exit 1; fi
  for f in "${files[@]}"; do
    echo "==> load $f"
    docker load -i "$f"
  done
  echo "完成。可用 'docker images | grep dsh' 自检。"
}

case "${1:-}" in
  pull)  cmd_pull ;;
  build) cmd_build ;;
  load)  cmd_load ;;
  list)  cmd_list ;;
  *) echo "用法：$0 {pull|build|load|list} [清单文件|目录] [输出目录]"; exit 2 ;;
esac
