#!/bin/bash
# B27-I05 用例 02：不存在的 tag 注入。
# 注入：登录通过，假 docker pull 对不存在的 tag 返回 manifest unknown。
# 期望：本轮记 lastResult=failed；变更前失败，Pod 镜像/Revision 不动；
#       恢复可用镜像后下一轮自愈回到 ok。
# 全程临时目录打桩，不触碰线上 Pod。
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$HERE/lib-stub.sh"

stub_setup "platform-core" "$HERE/../state.lib.sh"
# shellcheck source=/dev/null
source "$HERE/../health.lib.sh"

stub_snapshot
stub_inject "missing-tag"

echo "== 注入：目标 tag=v999 在 ACR/30002 不存在（假 docker pull manifest unknown） =="
stub_update_flow "platform-core" "v999" || true
stub_assert_evidence "platform-core" no || exit 1

echo "== 自愈：恢复可用镜像，重跑同一流程（基线 v1） =="
stub_heal
stub_update_flow "platform-core" "v1" || true
stub_assert_healed "platform-core" || exit 1

echo "CASE_02 PASS"
