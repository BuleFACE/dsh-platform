#!/bin/bash
# B27-I05 用例 03：ACR 不可达注入。
# 注入：假 docker login / pull 与假 curl 到 ACR 均返回网络不可达（rc 7）。
# 期望：本轮记 lastResult=failed；变更前失败，Pod 镜像/Revision 不动；
#       网络恢复后下一轮自愈回到 ok。
# 口径说明：本用例复刻 dsh-update.sh 的变更前失败分支（登录/拉取阶段网络不通）；
#       同步器发现阶段（acr_discover）不可达仍按 README 口径保持现状、不改 lastResult，
#       那一分支由 I04 接线时覆盖，不在本库断言范围。
# 全程临时目录打桩，不触碰线上 Pod。
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$HERE/lib-stub.sh"

stub_setup "platform-core" "$HERE/../state.lib.sh"
# shellcheck source=/dev/null
source "$HERE/../health.lib.sh"

stub_snapshot
stub_inject "acr-unreachable"

echo "== 注入：ACR 网络不可达（假 docker login/pull 与假 curl rc=7），目标 tag=v2 =="
stub_update_flow "platform-core" "v2" || true
stub_assert_evidence "platform-core" no || exit 1

echo "== 自愈：网络恢复，重跑同一流程（基线 v1） =="
stub_heal
stub_update_flow "platform-core" "v1" || true
stub_assert_healed "platform-core" || exit 1

echo "CASE_03 PASS"
