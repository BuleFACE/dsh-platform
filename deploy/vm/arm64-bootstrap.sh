#!/usr/bin/env bash
# B33-W0-A · ARM64（麒麟 V10 / cgroup v1）k3s 引导脚本 —— 幂等，可重复执行
#
# 用途：把一台空白 aarch64 主机准备成能拉 ACR 镜像、能跑 dsh23 的 k3s 单节点，
#   覆盖 B32 ARM64 真机预检里踩到的三件事（见 docs/reviews/B32-ARM64真机部署-回执.md §2.1）：
#     1) 麒麟源缺 container-selinux / selinux-policy-base → 安装脚本直接失败；
#     2) cgroup v1 下 containerd 2.x 已 SystemdCgroup=true，kubelet 却是 cgroupfs → 必须对齐 systemd；
#     3) 新机没有 ACR 凭据：registries.yaml + imagePullSecret 都得现场生成。
#
# 幂等口径：
#   - k3s 已装且 active → 不重装（只校正 config / registries 两处，内容相同则连重启都不做）。
#   - Namespace dsh23 已存在 → 不动。
#   - Secret acr-cred 已存在 → 覆盖为本案值（`kubectl apply`，不改别的字段）。
#
# 用法（目标机 root，直登或 sudo -i）：
#   bash deploy/vm/arm64-bootstrap.sh                 # 全流程
#   bash deploy/vm/arm64-bootstrap.sh --dry-run       # 只打印将要做什么，不落盘
#   bash deploy/vm/arm64-bootstrap.sh --skip-install  # k3s 已手工装好，只配 cgroup/凭据/secret
#
# 前置：
#   ~/.dsh-secrets/acr.env（600，不入库）至少两行：
#     ACR_USERNAME=buleface
#     ACR_PASSWORD=******
#   可选 ACR_REGISTRY=crpi-xxxx.cn-beijing.personal.cr.aliyuncs.com（缺省用下方 DEFAULT_ACR_HOST，
#   与 deploy/releases/latest.yaml 的 registry.host 同一口径；这不是凭据，允许有默认值）。
#
# 判据（脚本末尾自检，全部要绿才算准备完成）：
#   kubectl get nodes → Ready；
#   kubelet 命令行含 cgroup-driver=systemd；
#   /etc/rancher/k3s/registries.yaml 存在且 600；
#   kubectl -n dsh23 get secret acr-cred → 存在。
#
# 红线：本脚本不 apply 任何业务清单、不建 PVC/PV、不动 dsh23 之外的命名空间。
set -euo pipefail

DEFAULT_ACR_HOST="crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com"
ACR_ENV="${DSH_ACR_ENV:-$HOME/.dsh-secrets/acr.env}"
K3S_CONFIG_DIR=/etc/rancher/k3s
K3S_CONFIG=$K3S_CONFIG_DIR/config.yaml
K3S_REGISTRIES=$K3S_CONFIG_DIR/registries.yaml
NAMESPACE="${DSH_NAMESPACE:-dsh23}"
PULL_SECRET="${DSH_PULL_SECRET:-acr-cred}"
DRY_RUN=0
SKIP_INSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    -h|--help) sed -n '1,40p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "ERR: 未知参数 $1（见 --help）" >&2; exit 64 ;;
  esac
done

log()  { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '[%s] WARN %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die()  { printf '[%s] ERR %s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }
run()  { if [ "$DRY_RUN" = "1" ]; then echo "  DRY: $*"; else "$@"; fi; }

# ---------- 0. 身份与架构 ----------
[ "$(id -u)" = "0" ] || die "需要 root（curl | sh 装 k3s、写 /etc/rancher）。请 sudo -i 后重跑。"
ARCH=$(uname -m)
case "$ARCH" in
  aarch64|arm64) : ;;
  *) die "本脚本只服务 ARM64 真机（当前 $ARCH）。x86 测试机走 deploy/vm/dsh-sync.sh 那套。" ;;
esac
log "arch=$ARCH  distro=$(. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-unknown}")"

# ---------- 1. cgroup 版本 ----------
CGROUP_VER=v2
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  CGROUP_VER=v2
elif mount | grep -q 'cgroup .*type cgroup'; then
  CGROUP_VER=v1
fi
log "cgroup=$CGROUP_VER"
[ "$CGROUP_VER" = "v1" ] || warn "非 cgroup v1：本脚本仍按 systemd 驱动对齐（cgroup v2 下同样推荐）"

# ---------- 2. 磁盘（k3s + containerd + 镜像同盘，驱逐阈值 15%）----------
DF_AVAIL=$(df -Pk / | awk 'NR==2{print $4}')
DF_PCT=$(df -Pk / | awk 'NR==2{print $5}' | tr -d '%')
log "根盘可用 ${DF_AVAIL}KB（已用 ${DF_PCT}%）"
if [ "${DF_AVAIL}" -lt $((40 * 1024 * 1024)) ]; then
  warn "根盘可用不足 40G：拉三个业务镜像 + 依赖可能不够（B32 回执判据是 ≥40G）"
fi

# ---------- 3. ACR 凭据（只读文件，不 echo 口令）----------
[ -f "$ACR_ENV" ] || die "缺 $ACR_ENV（600，含 ACR_USERNAME / ACR_PASSWORD）"
perm=$(stat -c '%a' "$ACR_ENV" 2>/dev/null || echo "???")
[ "$perm" = "600" ] || warn "$ACR_ENV 权限是 $perm，建议 chmod 600"

kv() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ACR_ENV" | tail -n1 | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"; }
ACR_USERNAME=$(kv ACR_USERNAME)
ACR_PASSWORD=$(kv ACR_PASSWORD)
ACR_REGISTRY=$(kv ACR_REGISTRY)
ACR_REGISTRY="${ACR_REGISTRY:-$DEFAULT_ACR_HOST}"
[ -n "$ACR_USERNAME" ] && [ -n "$ACR_PASSWORD" ] || die "$ACR_ENV 缺 ACR_USERNAME 或 ACR_PASSWORD"
log "ACR host=$ACR_REGISTRY user=$ACR_USERNAME pass=***(${#ACR_PASSWORD} chars)"

# ---------- 4. 写 k3s 配置（kubelet cgroup-driver）----------
desired_config="# 由 deploy/vm/arm64-bootstrap.sh 生成（B33-W0-A）。手改请同步脚本。
kubelet-arg:
  - cgroup-driver=systemd
"
CONFIG_CHANGED=0
if [ -f "$K3S_CONFIG" ] && [ "$(cat "$K3S_CONFIG")" = "$desired_config" ]; then
  log "SKIP $K3S_CONFIG 已是最新"
else
  if [ -f "$K3S_CONFIG" ]; then
    log "WARN 覆盖既有 $K3S_CONFIG（原内容备份为 $K3S_CONFIG.bak.$(date +%s)）"
    run cp -a "$K3S_CONFIG" "$K3S_CONFIG.bak.$(date +%s)"
  fi
  if [ "$DRY_RUN" = "1" ]; then
    echo "  DRY: write $K3S_CONFIG"
  else
    mkdir -p "$K3S_CONFIG_DIR"
    printf '%s' "$desired_config" > "$K3S_CONFIG"
  fi
  CONFIG_CHANGED=1
  log "WROTE $K3S_CONFIG（kubelet cgroup-driver=systemd）"
fi

# ---------- 5. 写 registries.yaml（凭据来自 acr.env，不硬编码）----------
desired_reg="configs:
  \"${ACR_REGISTRY}\":
    auth:
      username: \"${ACR_USERNAME}\"
      password: \"${ACR_PASSWORD}\"
"
REG_CHANGED=0
if [ -f "$K3S_REGISTRIES" ] && [ "$(cat "$K3S_REGISTRIES")" = "$desired_reg" ]; then
  log "SKIP $K3S_REGISTRIES 已是最新"
else
  if [ "$DRY_RUN" = "1" ]; then
    echo "  DRY: write $K3S_REGISTRIES (600)"
  else
    mkdir -p "$K3S_CONFIG_DIR"
    umask 077
    printf '%s' "$desired_reg" > "$K3S_REGISTRIES"
    chmod 600 "$K3S_REGISTRIES"
  fi
  REG_CHANGED=1
  log "WROTE $K3S_REGISTRIES（600，ACR auth）"
fi

# ---------- 6. 装 k3s（已装即跳过）----------
K3S_INSTALLED=0
if command -v k3s >/dev/null 2>&1 || [ -x /usr/local/bin/k3s ]; then
  K3S_INSTALLED=1
fi
if [ "$K3S_INSTALLED" = "1" ] || [ "$SKIP_INSTALL" = "1" ]; then
  log "SKIP 安装：k3s 已存在或指定 --skip-install（$(k3s --version 2>/dev/null | head -1 || echo 'unknown')）"
else
  log "安装 k3s：INSTALL_K3S_SKIP_SELINUX_RPM=true（麒麟源缺 container-selinux，SELinux 为 Disabled）"
  if [ "$DRY_RUN" = "1" ]; then
    echo "  DRY: curl -sfL https://get.k3s.io | INSTALL_K3S_SKIP_SELINUX_RPM=true sh -s - server --kubelet-arg=cgroup-driver=systemd"
  else
    # 配置已落在 config.yaml，安装器会自动带 --kubelet-arg；命令行再显式给一次，双保险
    curl -sfL https://get.k3s.io | INSTALL_K3S_SKIP_SELINUX_RPM=true sh -s - server \
      --kubelet-arg=cgroup-driver=systemd
  fi
fi

# ---------- 7. 配置变更后重启并等 Ready ----------
if [ "$DRY_RUN" != "1" ] && { [ "$CONFIG_CHANGED" = "1" ] || [ "$REG_CHANGED" = "1" ]; }; then
  if systemctl is-active --quiet k3s; then
    log "配置变更 → systemctl restart k3s"
    systemctl restart k3s
  fi
elif [ "$DRY_RUN" = "1" ]; then
  echo "  DRY: 配置有变更时 systemctl restart k3s"
fi

if [ "$DRY_RUN" != "1" ]; then
  for i in $(seq 1 60); do
    if kubectl get nodes 2>/dev/null | grep -qw Ready; then break; fi
    sleep 3
  done
fi

# ---------- 8. Namespace + imagePullSecret ----------
if [ "$DRY_RUN" = "1" ]; then
  echo "  DRY: kubectl create namespace $NAMESPACE --dry-run=client -o yaml | kubectl apply -f -"
  echo "  DRY: kubectl -n $NAMESPACE create secret docker-registry $PULL_SECRET --dry-run=client -o yaml | kubectl apply -f -"
else
  kubectl create namespace "$NAMESPACE" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl -n "$NAMESPACE" create secret docker-registry "$PULL_SECRET" \
    --docker-server="$ACR_REGISTRY" \
    --docker-username="$ACR_USERNAME" \
    --docker-password="$ACR_PASSWORD" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  log "applied: ns/$NAMESPACE、secret/$PULL_SECRET"
fi

# ---------- 9. 自检 ----------
if [ "$DRY_RUN" = "1" ]; then
  log "DRY-RUN 结束，未改动任何文件与集群"
  exit 0
fi

rc=0
node_line=$(kubectl get nodes -o wide 2>/dev/null | sed -n '2p' || true)
[ -n "$node_line" ] && log "node: $node_line" || { warn "kubectl get nodes 无输出"; rc=1; }
kubectl get nodes 2>/dev/null | grep -qw Ready || { warn "节点未 Ready"; rc=1; }

if ps -eo args 2>/dev/null | grep -q '[k]ubelet.*cgroup-driver=systemd'; then
  log "OK kubelet cgroup-driver=systemd"
else
  warn "未见 kubelet --cgroup-driver=systemd（检查 $K3S_CONFIG 与 journalctl -u k3s）"
  rc=1
fi

[ -f "$K3S_REGISTRIES" ] && [ "$(stat -c '%a' "$K3S_REGISTRIES")" = "600" ] \
  && log "OK registries.yaml 600" || { warn "registries.yaml 缺失或权限不是 600"; rc=1; }

kubectl -n "$NAMESPACE" get secret "$PULL_SECRET" >/dev/null 2>&1 \
  && log "OK secret/$NAMESPACE/$PULL_SECRET" || { warn "imagePullSecret 未创建"; rc=1; }

log "结束：rc=$rc（0=准备完成；下一步 01 预检 + 清单渲染 + apply）"
exit "$rc"
