#!/usr/bin/env bash
# B33-W0-A 清障 · engine-bridge 三处 hostPath 渲染器（幂等、无副作用默认）
#
# 背景：deploy/k8s/dsh23/engine-bridge.yaml 原先把三个宿主机目录写死成 /home/raticat/...
#   （B32 现网 x86 测试机 192.168.66.10 的绝对路径）。换机（尤其 ARM64 真机）照抄 apply，
#   hostPath type=Directory 找不到目录 → Pod 永远 ContainerCreating，且 reason 只在 describe 里。
# 做法：清单里只留占位 __DSH_RUNTIME_HOSTPATH__ / __DSH_SHIM_HOSTPATH__ / __DSH_B32PKG_HOSTPATH__，
#   由本脚本渲染。**不设任何环境变量时输出与现网逐字一致**（默认值见下），
#   所以「默认保持现网值」和「可被 overlay/patch 覆盖」两件事同时成立。
#
# 用法（测试机或发布机，任选其一）：
#   bash deploy/k8s/dsh23/render-hostpaths.sh --out /tmp/engine-bridge.yaml
#   DSH_RUNTIME_HOSTPATH=/opt/dsh/runtime \
#   DSH_SHIM_HOSTPATH=/opt/dsh/shim \
#   DSH_B32PKG_HOSTPATH=/opt/dsh/b32-pkg \
#     bash deploy/k8s/dsh23/render-hostpaths.sh --out /tmp/engine-bridge.yaml
#   bash deploy/k8s/dsh23/render-hostpaths.sh --check-paths   # 只体检本机三个目录是否存在
#
# 约定：
#   - 不设 --out 时打到 stdout，便于 `| kubectl apply -f -`。
#   - 渲染后仍有 __DSH_ 残留 → 退出码 2（占位名写错/漏传）。
#   - 本脚本不改清单文件本身，也不写集群。
#   - 路径里若含 sed 分隔符 # 或 & ，先 `export` 后改用 `--out` 再手工核对；
#     生产值都是常规 / 路径，不为此引 python 依赖。
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC="$HERE/engine-bridge.yaml"
OUT=""
CHECK_PATHS=0

# ===== 现网默认值（= B32 现网 x86 测试机实测路径，勿随意改）=====
: "${DSH_RUNTIME_HOSTPATH:=/home/raticat/b31-runtime/runtime/dsh}"
: "${DSH_SHIM_HOSTPATH:=/home/raticat/dsh23-src/deploy/docker}"
: "${DSH_B32PKG_HOSTPATH:=/home/raticat/b32-pkg}"

while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      [ $# -ge 2 ] || { echo "ERR: --out 需要参数" >&2; exit 64; }
      OUT="$2"; shift 2 ;;
    --src)
      [ $# -ge 2 ] || { echo "ERR: --src 需要参数" >&2; exit 64; }
      SRC="$2"; shift 2 ;;
    --check-paths)
      CHECK_PATHS=1; shift ;;
    -h|--help)
      sed -n '1,25p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *)
      echo "ERR: 未知参数 $1（见 --help）" >&2; exit 64 ;;
  esac
done

[ -f "$SRC" ] || { echo "ERR: 找不到清单 $SRC" >&2; exit 66; }

if [ "$CHECK_PATHS" = "1" ]; then
  rc=0
  for pair in "runtime:$DSH_RUNTIME_HOSTPATH" "shim:$DSH_SHIM_HOSTPATH" "b32pkg:$DSH_B32PKG_HOSTPATH"; do
    name=${pair%%:*}; path=${pair#*:}
    if [ -d "$path" ]; then
      echo "OK   hostPath[$name] $path"
    else
      echo "MISS hostPath[$name] $path  （type=Directory 下 Pod 会停在 ContainerCreating）"
      rc=1
    fi
  done
  exit "$rc"
fi

render() {
  sed -e "s#__DSH_RUNTIME_HOSTPATH__#${DSH_RUNTIME_HOSTPATH}#g" \
      -e "s#__DSH_SHIM_HOSTPATH__#${DSH_SHIM_HOSTPATH}#g" \
      -e "s#__DSH_B32PKG_HOSTPATH__#${DSH_B32PKG_HOSTPATH}#g" "$SRC"
}

# 只查值行（排除以 # 开头的注释，注释里本来就要写占位名）
leftover() { grep -v '^[[:space:]]*#' | grep '__DSH_' || true; }

if [ -n "$OUT" ]; then
  render > "$OUT"
  if [ -n "$(leftover < "$OUT")" ]; then
    echo "ERR: $OUT 仍含未替换占位（非注释行 grep __DSH_）：" >&2
    leftover < "$OUT" >&2
    exit 2
  fi
  echo "WROTE: $OUT"
  echo "  runtime=$DSH_RUNTIME_HOSTPATH"
  echo "  shim   =$DSH_SHIM_HOSTPATH"
  echo "  b32pkg =$DSH_B32PKG_HOSTPATH"
else
  out=$(render)
  if [ -n "$(printf '%s\n' "$out" | leftover)" ]; then
    echo "ERR: 渲染结果仍含未替换占位（非注释行 grep __DSH_）" >&2
    exit 2
  fi
  printf '%s\n' "$out"
fi
