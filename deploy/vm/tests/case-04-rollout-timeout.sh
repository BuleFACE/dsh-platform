#!/bin/bash
# B27-I05 用例 04：rollout 超时注入。
# 注入：set image 下发后，假 rollout status 一直不就绪（超时）；桩内不真实等待 300s，
#       超时阈值由 STUB_ROLLOUT_TIMEOUT 注入（默认 300s，对齐 dsh-update.sh 口径）。
# 期望：自动 rollout undo 回基线，本轮记 lastResult=failed；最终 Pod 镜像/Revision 与
#       注入前一致（未被新模板替换）；故障解除后下一轮自愈回到 ok。
# 全程临时目录打桩，不触碰线上 Pod。
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$HERE/lib-stub.sh"

stub_setup "engine-bridge" "$HERE/../state.lib.sh"
# shellcheck source=/dev/null
source "$HERE/../health.lib.sh"

stub_snapshot
stub_inject "rollout-timeout"

echo "== 注入：rollout 超时（假 rollout status 未就绪，STUB_ROLLOUT_TIMEOUT=${STUB_ROLLOUT_TIMEOUT:-300s}），目标 tag=v2 =="
stub_update_flow "engine-bridge" "v2" || true
# 本分支允许出现 set image / rollout undo 命令，但undo后现场必须回到基线
stub_assert_evidence "engine-bridge" yes || exit 1

echo "== 自愈：故障解除，重跑同一流程（基线 v1） =="
stub_heal
stub_update_flow "engine-bridge" "v1" || true
stub_assert_healed "engine-bridge" || exit 1

echo "CASE_04 PASS"
