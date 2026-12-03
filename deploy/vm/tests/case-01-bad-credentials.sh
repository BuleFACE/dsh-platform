#!/bin/bash
# B27-I05 用例 01：坏凭据注入。
# 注入：假 docker login 对 ACR 返回 401（凭据失效）。
# 期望：本轮记 lastResult=failed；变更前失败，不发任何变更命令，Pod 镜像/Revision 不动；
#       恢复有效凭据后下一轮自愈回到 ok。
# 全程临时目录打桩，不触碰线上 Pod。
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$HERE/lib-stub.sh"

stub_setup "platform-core" "$HERE/../state.lib.sh"
# shellcheck source=/dev/null
source "$HERE/../health.lib.sh"

stub_snapshot
stub_inject "bad-credentials"

echo "== 注入：ACR 凭据失效（假 docker login 401），目标 tag=v2 =="
stub_update_flow "platform-core" "v2" || true
stub_assert_evidence "platform-core" no || exit 1

echo "== 自愈：恢复有效凭据，重跑同一流程（基线 v1） =="
stub_heal
stub_update_flow "platform-core" "v1" || true
stub_assert_healed "platform-core" || exit 1

echo "CASE_01 PASS"
