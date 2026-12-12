#!/usr/bin/env bash
# dsh23 清单渲染器（hostPath + Gitea 地址 + engine resolver）——幂等、默认无副作用
#
# 背景（B33-W0-A）：deploy/k8s/dsh23/engine-bridge.yaml 原先把三个宿主机目录写死成
#   /home/raticat/...（B32 现网 x86 测试机 192.168.66.10 的绝对路径）。换机（尤其 ARM64 真机）
#   照抄 apply，hostPath type=Directory 找不到目录 → Pod 永远 ContainerCreating，且 reason 只在 describe 里。
# 背景（B33-W0-C / D4）：同一文件把 DSH_GITEA_BASE_URL 写死成 http://192.168.66.10:3300，
#   公网/内网新环境都不可达；而 materializeProfile 是 fail-closed（clone 失败就不拉起常驻进程，
#   turn 直接报「SDK 常驻进程子进程句柄不可用」）。ARM64 现场只能靠 nohup python gitserve.py 绕过。
# 背景（B33-W0-C / D2）：deploy/platform-core/01-config.yaml 的 DSH__ENGINE__RESOLVER 写死
#   scheduler，没部署调度器的新机只能部署时手改，别人复现不了。
#
# 做法：清单里只留占位，由本脚本渲染。默认值见下方（B34-I01 起为 dsh-agent-platform / 90 机口径），
#   全部可用 env 覆盖（同名变量），所以「开箱可跑」和「可被 env / overlay 覆盖」两件事同时成立。
#   三类占位同一套设计：占位名 = __DSH_<名>__，env 名 = DSH_<名>，默认值 = 本脚本下方 DEFAULT 段。
#
# 用法（测试机或发布机）：
#   bash deploy/k8s/dsh23/render-hostpaths.sh --out /tmp/engine-bridge.yaml
#   bash deploy/k8s/dsh23/render-hostpaths.sh --out /tmp/engine-bridge.yaml \
#        --platform-core-out /tmp/01-config.yaml                     # 两份一起渲
#   DSH_RUNTIME_HOSTPATH=/opt/dsh-agent/runtime/dsh \
#   DSH_SHIM_HOSTPATH=/opt/dsh-agent/shim \
#   DSH_B32PKG_HOSTPATH=/opt/dsh-agent/b32-pkg \
#   DSH_GITEA_BASE_URL=http://git-standin.dsh-agent-platform.svc.cluster.local:3300 \
#     bash deploy/k8s/dsh23/render-hostpaths.sh --out /tmp/engine-bridge.yaml
#   DSH_ENGINE_RESOLVER=static \
#     bash deploy/k8s/dsh23/render-hostpaths.sh --platform-core-out /tmp/01-config.yaml
#   bash deploy/k8s/dsh23/render-hostpaths.sh --check-paths   # 体检三个 hostPath 目录 + gitea/resolver 形状
#
# 约定：
#   - 既不给 --out 也不给 --platform-core-out 时，stdout 只打 engine-bridge（与改前行为一致，
#     便于 `| kubectl apply -f -`）；给了任一输出参数就只写文件、stdout 只打 WROTE 行。
#   - 渲染后仍有 __DSH_ 残留（非注释行）→ 退出码 2（占位名写错/漏传）。
#   - 01-config.yaml 里 __SCHEDULER_SERVICE__ / __ENGINE_BRIDGE_SERVICE__ / __MONGO_SERVICE__ /
#     __MINIO_SERVICE__ 属部署 overlay 的职责，本脚本不渲染，只把它们列出来提醒（不报错）。
#   - 本脚本不改清单文件本身，也不写集群。
#   - 路径值里若含 sed 分隔符 # 或 & ，先 export 再手工核对渲染结果；生产值都是常规 / 路径或
#     http:// 地址，不为此引 python 依赖。
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC="$HERE/engine-bridge.yaml"
# platform-core 的清单在 deploy/platform-core/（与 deploy/k8s/dsh23/ 平级，故回退两级）
PC_SRC="$(cd "$HERE/../.." && pwd)/platform-core/01-config.yaml"
OUT=""
PC_OUT=""
CHECK_PATHS=0

# ===== 默认值（B34-I01：90 机 / dsh-agent-platform 口径）=====
# 改前默认值是已退役 x86 测试机（raticat@192.168.66.10）的个人家目录与地址，换机无法复现，
# 故一并归位：hostPath 统一到目标机的 /opt/dsh-agent/<件>（与机器/用户无关，90 机按此落盘），
# gitea 默认走集群内 DNS 的替身（先 apply git-standin.yaml 即可跑通链路，生产按 README §5.5 换真 Gitea）。
# resolver 保持 scheduler（有调度器的老环境行为不变；无调度器的新机置 DSH_ENGINE_RESOLVER=static）。
# 目标机目录布局不同不必改本文件：用同名 env 覆盖即可，--check-paths 会把缺失目录报成 MISS。
: "${DSH_RUNTIME_HOSTPATH:=/opt/dsh-agent/runtime/dsh}"
: "${DSH_SHIM_HOSTPATH:=/opt/dsh-agent/shim}"
: "${DSH_B32PKG_HOSTPATH:=/opt/dsh-agent/b32-pkg}"
: "${DSH_GITEA_BASE_URL:=http://git-standin.dsh-agent-platform.svc.cluster.local:3300}"
: "${DSH_ENGINE_RESOLVER:=scheduler}"

usage() { sed -n '1,37p' "${BASH_SOURCE[0]}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      [ $# -ge 2 ] || { echo "ERR: --out 需要参数" >&2; exit 64; }
      OUT="$2"; shift 2 ;;
    --platform-core-out)
      [ $# -ge 2 ] || { echo "ERR: --platform-core-out 需要参数" >&2; exit 64; }
      PC_OUT="$2"; shift 2 ;;
    --src)
      [ $# -ge 2 ] || { echo "ERR: --src 需要参数" >&2; exit 64; }
      SRC="$2"; shift 2 ;;
    --platform-core-src)
      [ $# -ge 2 ] || { echo "ERR: --platform-core-src 需要参数" >&2; exit 64; }
      PC_SRC="$2"; shift 2 ;;
    --check-paths)
      CHECK_PATHS=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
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
  # Gitea 地址只做形状体检：换机最常见的是照抄 x86 测试机地址（192.168.66.10）。
  case "$DSH_GITEA_BASE_URL" in
    http://*|https://*) echo "OK   DSH_GITEA_BASE_URL=$DSH_GITEA_BASE_URL" ;;
    *) echo "WARN DSH_GITEA_BASE_URL=$DSH_GITEA_BASE_URL  （应为 http(s)://host:port）" ;;
  esac
  case "$DSH_GITEA_BASE_URL" in
    *192.168.66.10*) echo "WARN DSH_GITEA_BASE_URL 指向现网 x86 测试机 192.168.66.10；目标机通常不可达 → materializeProfile fail-closed" ;;
  esac
  case "$DSH_ENGINE_RESOLVER" in
    static|scheduler) echo "OK   DSH_ENGINE_RESOLVER=$DSH_ENGINE_RESOLVER" ;;
    *) echo "WARN DSH_ENGINE_RESOLVER=$DSH_ENGINE_RESOLVER  （loader 只接受 static | scheduler，非法值启动即 ConfigError）" ;;
  esac
  exit "$rc"
fi

render_engine_bridge() {
  sed -e "s#__DSH_RUNTIME_HOSTPATH__#${DSH_RUNTIME_HOSTPATH}#g" \
      -e "s#__DSH_SHIM_HOSTPATH__#${DSH_SHIM_HOSTPATH}#g" \
      -e "s#__DSH_B32PKG_HOSTPATH__#${DSH_B32PKG_HOSTPATH}#g" \
      -e "s#__DSH_GITEA_BASE_URL__#${DSH_GITEA_BASE_URL}#g" "$SRC"
}

render_platform_core() {
  sed -e "s#__DSH_ENGINE_RESOLVER__#${DSH_ENGINE_RESOLVER}#g" "$PC_SRC"
}

# 只查值行（排除以 # 开头的注释，注释里本来就要写占位名）
leftover() { grep -v '^[[:space:]]*#' "$1" | grep '__DSH_' || true; }
# overlay 负责的其它占位，只提醒不判错。
# 必须排除 env 名自带的 `__`（DSH__ENGINE__RESOLVER 会误报 `__ENGINE__`）：
# 只认「前面不是字母数字下划线」且同样以 __ 收尾的整段占位。
overlay_placeholders() {
  # 无匹配时 grep 返回 1，pipefail 下会把这个函数变成失败（set -e 直接退出脚本），
  # 所以整段用 { …; } || true 兜住：这是「只提醒」的查询，永不判错。
  { grep -v '^[[:space:]]*#' "$1" \
    | grep -oE '(^|[^A-Za-z0-9_])__[A-Z0-9_]+__' \
    | sed -E 's/^[^_]+//' | sort -u | tr '\n' ' '; } || true
}

# 渲染落到临时文件再判：不经命令替换，避免 $(...) 吃掉文件末尾空行、破坏「逐字一致」
check_or_die() {
  local label="$1" f="$2" rest
  if [ -n "$(leftover "$f")" ]; then
    echo "ERR: $label 渲染结果仍含未替换的 __DSH_ 占位（非注释行）：" >&2
    leftover "$f" >&2
    exit 2
  fi
  rest=$(overlay_placeholders "$f")
  if [ -n "$rest" ]; then
    echo "INFO: $label 仍含 overlay 占位（不属本脚本职责）：$rest"
  fi
}

TMP=$(mktemp -d "${TMPDIR:-/tmp}/dsh23-render.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

if [ -n "$OUT" ] || [ -n "$PC_OUT" ]; then
  if [ -n "$OUT" ]; then
    render_engine_bridge > "$TMP/engine-bridge.yaml"
    check_or_die "$OUT" "$TMP/engine-bridge.yaml"
    cat "$TMP/engine-bridge.yaml" > "$OUT"
    echo "WROTE: $OUT"
    echo "  runtime=$DSH_RUNTIME_HOSTPATH"
    echo "  shim   =$DSH_SHIM_HOSTPATH"
    echo "  b32pkg =$DSH_B32PKG_HOSTPATH"
    echo "  gitea  =$DSH_GITEA_BASE_URL"
  fi
  if [ -n "$PC_OUT" ]; then
    [ -f "$PC_SRC" ] || { echo "ERR: 找不到清单 $PC_SRC" >&2; exit 66; }
    render_platform_core > "$TMP/01-config.yaml"
    check_or_die "$PC_OUT" "$TMP/01-config.yaml"
    cat "$TMP/01-config.yaml" > "$PC_OUT"
    echo "WROTE: $PC_OUT"
    echo "  resolver=$DSH_ENGINE_RESOLVER"
  fi
else
  # 保持改前行为：默认 stdout 只打 engine-bridge 渲染结果
  render_engine_bridge > "$TMP/engine-bridge.yaml"
  check_or_die "stdout" "$TMP/engine-bridge.yaml"
  cat "$TMP/engine-bridge.yaml"
fi
