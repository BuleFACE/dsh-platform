#!/usr/bin/env bash
# B32 收口（2026-12-09）：测试机 k3s 冷启动后 CNI 插件找不到的固化修法。
#
# 症状：k3s 反复 auto-restart，journal 里只有一行 fatal：
#   Error: failed to find host-local: exec: "host-local": executable file not found in $PATH
# 根因：k3s 的 CNI 插件（host-local / bridge / portmap …）是
#   /var/lib/rancher/k3s/data/current/bin/ 下的软链，二进制齐全且可执行；
#   但某些冷启动场景（本例为 2026-12-09 06:11 该 VM 被热调整内存后重启）
#   k3s 进程的 PATH 里没有 data/current/bin，exec.LookPath 直接失败 → server 起不来。
#   与磁盘、权限、CNI 二进制完整性无关（不要重装 k3s、不要清 data 目录）。
#
# 修法：给 k3s.service 加一个 drop-in，把数据目录 bin 前置进 PATH。
#   幂等：内容相同则不动；执行后 daemon-reload，并只在 k3s 非 active 时 start。
#
# 用法（测试机 192.168.66.10 上，sudo）：
#   sudo bash deploy/vm/k3s-path-dropin.sh
#
# 判据：systemctl is-active k3s → active；kubectl get nodes → Ready；
#   journalctl -u k3s | grep host-local → 不再出现 fatal。
set -euo pipefail

DROPIN_DIR=/etc/systemd/system/k3s.service.d
DROPIN=$DROPIN_DIR/10-path.conf
DATA_BIN=/var/lib/rancher/k3s/data/current/bin

if [ ! -x "$DATA_BIN/host-local" ] && [ ! -L "$DATA_BIN/host-local" ]; then
  echo "WARN: $DATA_BIN/host-local 不存在——先确认 k3s data 目录是否完整（current 软链是否指对）" >&2
fi

mkdir -p "$DROPIN_DIR"
desired="[Service]
Environment=PATH=${DATA_BIN}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

if [ -f "$DROPIN" ] && [ "$(cat "$DROPIN")" = "$desired" ]; then
  echo "SKIP: $DROPIN 已是最新"
else
  printf '%s\n' "$desired" > "$DROPIN"
  echo "WROTE: $DROPIN"
fi

systemctl daemon-reload
if ! systemctl is-active --quiet k3s; then
  systemctl start k3s
  echo "STARTED: k3s"
else
  echo "SKIP: k3s 已 active，未重启（drop-in 在下次启动生效）"
fi

echo "--- 核验"
systemctl is-active k3s || true
kubectl get nodes 2>/dev/null || echo "kubectl 未就绪，稍后重试"